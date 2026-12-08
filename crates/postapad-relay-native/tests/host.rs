//! Host glue tests: a real server on a loopback port, driven by a WebSocket client.
//! Waits are for events (a frame, a close), never for a fixed time.

use std::net::SocketAddr;

use futures_util::{SinkExt, StreamExt};
use postapad_relay_native::Settings;
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

const ID1: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const ID2: &str = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const HELLO: &str = r#"{"t":"hello","v":1,"client":"test/1"}"#;

struct Running {
    addr: SocketAddr,
    stop: Option<oneshot::Sender<()>>,
    task: tokio::task::JoinHandle<()>,
}

impl Running {
    async fn stop(mut self) {
        if let Some(s) = self.stop.take() {
            let _ = s.send(());
        }
        self.task.await.unwrap();
    }
}

async fn start(settings: Settings) -> Running {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (stop, rx) = oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        postapad_relay_native::serve(listener, settings, async {
            let _ = rx.await;
        })
        .await
        .unwrap();
    });
    Running {
        addr,
        stop: Some(stop),
        task,
    }
}

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect(addr: SocketAddr) -> Ws {
    let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/"))
        .await
        .unwrap();
    ws
}

async fn next_json(ws: &mut Ws) -> serde_json::Value {
    loop {
        match ws
            .next()
            .await
            .expect("socket ended")
            .expect("socket error")
        {
            Message::Text(t) => return serde_json::from_str(t.as_str()).unwrap(),
            Message::Ping(_) | Message::Pong(_) => {}
            other => panic!("unexpected frame {other:?}"),
        }
    }
}

async fn hello(ws: &mut Ws) -> serde_json::Value {
    ws.send(Message::text(HELLO)).await.unwrap();
    next_json(ws).await
}

/// The close code the server ends the socket with, or None when it just drops the TCP connection.
async fn close_code(ws: &mut Ws) -> Option<u16> {
    loop {
        match ws.next().await {
            Some(Ok(Message::Close(Some(f)))) => return Some(u16::from(f.code)),
            Some(Ok(Message::Close(None)) | Err(_)) | None => return None,
            Some(Ok(_)) => {}
        }
    }
}

#[tokio::test]
async fn hello_gets_welcome_and_ping_gets_pong() {
    let r = start(Settings::default()).await;
    let mut ws = connect(r.addr).await;
    let w = hello(&mut ws).await;
    assert_eq!(w["t"], "welcome");
    ws.send(Message::text(format!(r#"{{"t":"ping","id":"{ID1}"}}"#)))
        .await
        .unwrap();
    let p = next_json(&mut ws).await;
    assert_eq!(p["t"], "pong");
    drop(ws);
    r.stop().await;
}

#[tokio::test]
async fn allocate_returns_a_nameplate() {
    let r = start(Settings::default()).await;
    let mut ws = connect(r.addr).await;
    hello(&mut ws).await;
    ws.send(Message::text(format!(r#"{{"t":"allocate","id":"{ID2}"}}"#)))
        .await
        .unwrap();
    let a = next_json(&mut ws).await;
    assert_eq!(a["t"], "allocated");
    drop(ws);
    r.stop().await;
}

#[tokio::test]
async fn token_mode_refuses_hello_without_token() {
    let mut s = Settings::default();
    s.auth.mode = postapad_relay_native::config::AuthMode::Token;
    s.auth.token_sha256 = vec!["0".repeat(64)];
    let r = start(s).await;
    let mut ws = connect(r.addr).await;
    let e = hello(&mut ws).await;
    assert_eq!(e["t"], "error");
    assert_eq!(e["code"], "auth-required");
    assert_eq!(close_code(&mut ws).await, Some(1008));
    r.stop().await;
}

#[tokio::test]
async fn silent_socket_is_closed_after_hello_timeout() {
    let mut s = Settings::default();
    s.limits.hello_timeout_ms = Some(100);
    let r = start(s).await;
    let mut ws = connect(r.addr).await;
    // The close arrives from the timer armed from next_deadline(); we only wait for it.
    assert_eq!(close_code(&mut ws).await, Some(1008));
    r.stop().await;
}

#[tokio::test]
async fn oversized_text_frame_is_refused_and_closed() {
    let r = start(Settings::default()).await;
    let mut ws = connect(r.addr).await;
    hello(&mut ws).await;
    ws.send(Message::text("x".repeat(40 * 1024))).await.unwrap();
    let e = next_json(&mut ws).await;
    assert_eq!(e["code"], "too-large");
    assert_eq!(close_code(&mut ws).await, Some(1009));
    r.stop().await;
}

#[tokio::test]
async fn socket_limit_per_ip_closes_the_extra_connection() {
    let mut s = Settings::default();
    s.limits.max_sockets_per_ip = Some(1);
    let r = start(s).await;
    let mut a = connect(r.addr).await;
    hello(&mut a).await;
    let mut b = connect(r.addr).await;
    let e = next_json(&mut b).await;
    assert_eq!(e["code"], "rate-limited");
    assert_eq!(close_code(&mut b).await, Some(1008));
    r.stop().await;
}

#[tokio::test]
async fn disallowed_origin_is_rejected_and_listed_one_accepted() {
    let s = Settings {
        allowed_origins: vec!["https://app.example".into()],
        ..Settings::default()
    };
    let r = start(s).await;
    let url = format!("ws://{}/", r.addr);

    let mut bad = url.clone().into_client_request().unwrap();
    bad.headers_mut()
        .insert("origin", "https://evil.example".parse().unwrap());
    assert!(tokio_tungstenite::connect_async(bad).await.is_err());

    let mut good = url.clone().into_client_request().unwrap();
    good.headers_mut()
        .insert("origin", "https://app.example".parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(good).await.unwrap();
    assert_eq!(hello(&mut ws).await["t"], "welcome");

    // No Origin header (a native client) is accepted.
    let mut ws2 = connect(r.addr).await;
    assert_eq!(hello(&mut ws2).await["t"], "welcome");
    r.stop().await;
}

#[tokio::test]
async fn forwarder_binary_frame_is_refused_when_off() {
    let r = start(Settings::default()).await;
    let mut ws = connect(r.addr).await;
    hello(&mut ws).await;
    ws.send(Message::binary(vec![1u8; 30])).await.unwrap();
    let e = next_json(&mut ws).await;
    assert_eq!(e["code"], "forward-disabled");
    r.stop().await;
}

#[tokio::test]
async fn healthz_answers_ok() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let r = start(Settings::default()).await;
    let mut s = tokio::net::TcpStream::connect(r.addr).await.unwrap();
    s.write_all(b"GET /healthz HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).await.unwrap();
    assert!(out.starts_with("HTTP/1.1 200"), "{out}");
    r.stop().await;
}

#[cfg(feature = "test-log-all")]
#[tokio::test]
async fn log_all_records_frames_as_received() {
    let dir = std::env::temp_dir().join(format!("pp-relay-logall-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("frames.log");
    let _ = std::fs::remove_file(&file);
    let mut s = Settings::default();
    s.log.log_all_file = Some(file.clone());
    let r = start(s).await;
    let mut ws = connect(r.addr).await;
    hello(&mut ws).await;
    drop(ws);
    r.stop().await;
    let log = std::fs::read_to_string(&file).unwrap();
    assert!(log.contains("in ") && log.contains(r#""t":"hello""#));
    let _ = std::fs::remove_dir_all(&dir);
}
