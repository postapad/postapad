//! The axum side: accepts `WebSocket`s, checks the origin, and moves frames between sockets and the host
//! loop. It never looks inside a frame.

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use axum::Router;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use futures_util::{SinkExt, StreamExt};
use postapad_relay_core::{ConnId, IpKey};
use tokio::net::TcpListener;
use tokio::sync::mpsc;

use crate::config::Settings;
use crate::entropy::OsEntropy;
use crate::host::{Event, Out, spawn};

/// Largest WebSocket message the transport accepts. Above the core's own limits (32 KiB text, 64 KiB
/// payload) so the core can answer `too-large` itself.
const WS_MAX_MESSAGE: usize = 128 * 1024;

struct App {
    settings: Settings,
    events: mpsc::Sender<Event>,
    next_conn: AtomicU64,
}

/// The key per-IP limits count `ip` by: the core's [`IpKey::from_addr`] (IPv4 by address, IPv6 by
/// its /56), the same rule the Cloudflare host uses.
#[must_use]
pub fn ip_key(ip: IpAddr) -> IpKey {
    IpKey::from_addr(ip)
}

/// The client address: the configured proxy header's last entry if set and valid, else the socket peer.
fn client_ip(settings: &Settings, headers: &HeaderMap, peer: SocketAddr) -> IpAddr {
    if !settings.client_ip_header.is_empty()
        && let Some(v) = headers
            .get(settings.client_ip_header.as_str())
            .and_then(|v| v.to_str().ok())
        && let Some(last) = v.rsplit(',').next()
        && let Ok(ip) = last.trim().parse::<IpAddr>()
    {
        return ip;
    }
    peer.ip()
}

async fn health() -> &'static str {
    "ok"
}

async fn upgrade(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
    if !app.settings.origin_allowed(origin) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let ip = ip_key(client_ip(&app.settings, &headers, peer));
    ws.max_message_size(WS_MAX_MESSAGE)
        .max_frame_size(WS_MAX_MESSAGE)
        .on_upgrade(move |socket| connection(app, ip, socket))
}

async fn connection(app: Arc<App>, ip: IpKey, socket: WebSocket) {
    let conn = ConnId(app.next_conn.fetch_add(1, Ordering::Relaxed));
    let (tx, mut rx) = mpsc::channel::<Out>(app.settings.send_queue);
    if app.events.send(Event::Open { conn, ip, tx }).await.is_err() {
        return;
    }
    let (mut sink, mut stream) = socket.split();

    // Writer: executes what the host loop asks for, in order.
    let mut writer = tokio::spawn(async move {
        while let Some(out) = rx.recv().await {
            let (msg, last) = match out {
                Out::Text(t) => (Message::Text(t.into()), false),
                Out::Binary(b) => (Message::Binary(b.into()), false),
                Out::Close(code) => (
                    Message::Close(Some(CloseFrame {
                        code,
                        reason: "".into(),
                    })),
                    true,
                ),
            };
            if sink.send(msg).await.is_err() || last {
                break;
            }
        }
        let _ = sink.close().await;
    });

    // Reader: forwards frames to the host loop. Awaiting `send` is the back-pressure. It also stops when
    // the writer ends (the host closed this connection), so a silent peer cannot keep the task alive.
    loop {
        let msg = tokio::select! {
            m = stream.next() => match m {
                Some(Ok(m)) => m,
                _ => break,
            },
            _ = &mut writer => break,
        };
        let ev = match msg {
            Message::Text(t) => Event::Text(conn, t.as_str().to_owned()),
            Message::Binary(b) => Event::Binary(conn, b.to_vec()),
            Message::Close(_) => break,
            // WebSocket-level ping/pong is answered by the transport and is not a relay message.
            Message::Ping(_) | Message::Pong(_) => continue,
        };
        if app.events.send(ev).await.is_err() {
            break;
        }
    }
    let _ = app.events.send(Event::Closed(conn)).await;
    // The host drops its sender on close, which ends the writer once it has flushed.
    writer.abort();
}

/// Builds the router and the host loop. Returns the router, and a handle that ends when the loop stops
/// (after the router and its state are dropped).
///
/// # Errors
/// If the settings do not validate.
pub fn build(
    settings: Settings,
) -> Result<(Router, std::thread::JoinHandle<()>), crate::config::ConfigError> {
    settings.validate()?;
    let (events, rx) = mpsc::channel(1024);
    let for_auth = settings.clone();
    let handle = spawn(settings.clone(), move || for_auth.auth(), OsEntropy, rx);
    let app = Arc::new(App {
        settings,
        events,
        next_conn: AtomicU64::new(1),
    });
    let router = Router::new()
        .route("/", get(upgrade))
        .route("/healthz", get(health))
        .with_state(app);
    Ok((router, handle))
}

/// Serves on `listener` until `shutdown` completes.
///
/// # Errors
/// On a settings error or a failure of the listener.
pub async fn serve(
    listener: TcpListener,
    settings: Settings,
    shutdown: impl std::future::Future<Output = ()> + Send + 'static,
) -> Result<(), Box<dyn std::error::Error>> {
    let (router, handle) = build(settings)?;
    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown)
    .await?;
    // `router` was moved into serve and is dropped now, so the host loop ends.
    let _ = tokio::task::spawn_blocking(move || handle.join()).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn ip_keys_use_v4_number_and_v6_prefix() {
        assert_eq!(ip_key("1.2.3.4".parse().unwrap()), IpKey(0x0102_0304));
        assert_eq!(
            ip_key("::ffff:1.2.3.4".parse().unwrap()),
            IpKey(0x0102_0304)
        );
        assert_eq!(
            ip_key("2001:db8:1:2:aaaa::1".parse().unwrap()),
            ip_key("2001:db8:1:2:bbbb::2".parse().unwrap())
        );
        // One /56: every /64 inside it is the same client.
        assert_eq!(
            ip_key("2001:db8:1:200::1".parse().unwrap()),
            ip_key("2001:db8:1:2ff:ffff::9".parse().unwrap())
        );
        assert_ne!(
            ip_key("2001:db8:1:200::1".parse().unwrap()),
            ip_key("2001:db8:1:300::1".parse().unwrap())
        );
        // An IPv6 network never shares a key with an IPv4 address.
        assert_ne!(ip_key("::1.2.3.4".parse().unwrap()), IpKey(0x0102_0304));
    }

    #[test]
    fn proxy_header_used_only_when_configured() {
        let peer: SocketAddr = "10.0.0.1:1".parse().unwrap();
        let mut h = HeaderMap::new();
        h.insert(
            "x-forwarded-for",
            HeaderValue::from_static("9.9.9.9, 5.6.7.8"),
        );
        let mut s = Settings::default();
        assert_eq!(client_ip(&s, &h, peer), peer.ip());
        s.client_ip_header = "x-forwarded-for".into();
        assert_eq!(
            client_ip(&s, &h, peer),
            "5.6.7.8".parse::<IpAddr>().unwrap()
        );
        h.insert("x-forwarded-for", HeaderValue::from_static("garbage"));
        assert_eq!(client_ip(&s, &h, peer), peer.ip());
    }
}
