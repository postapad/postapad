//! The `/v1/inbox/` HTTP API (`docs/INBOX.md` section 4) as an axum router.

use std::any::Any;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{ConnectInfo, State};
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderValue, Method, Request, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use serde_json::{Value, json};

use crate::host::{ApiError, ApiResult, Host};
use crate::state::CacheNote;
use crate::ws;

const BODY_LIMIT: usize = 64 * 1024;

/// Names the client address the per-address limits count (the connecting address, or a trusted proxy's
/// forwarded address).
pub type ClientIp = Arc<dyn Fn(&HeaderMap, Option<SocketAddr>) -> String + Send + Sync>;

/// Takes a slot for one open live socket from the embedding server's own connection limits. `None`: the server
/// is at a limit, and the socket is refused. The returned value is held until the socket closes.
pub type SocketSlot =
    Arc<dyn Fn(&HeaderMap, Option<SocketAddr>) -> Option<Box<dyn Any + Send>> + Send + Sync>;

/// How the router finds the client address, and which limits an open live socket counts against.
#[derive(Clone)]
pub struct RouterOptions {
    pub client_ip: ClientIp,
    /// Asked once per live socket before the upgrade. `None`: no limit beyond the unauthenticated-socket cap.
    pub socket_slot: Option<SocketSlot>,
}

impl Default for RouterOptions {
    fn default() -> Self {
        RouterOptions {
            client_ip: Arc::new(|_, peer| {
                peer.map_or_else(|| "unknown".to_owned(), |a| a.ip().to_string())
            }),
            socket_slot: None,
        }
    }
}

#[derive(Clone)]
struct App {
    host: Host,
    opts: RouterOptions,
}

#[derive(Clone, Copy)]
enum Route {
    Info,
    Pair,
    Devices,
    Device,
    Messages,
    Claim,
    Release,
    Ack,
    Settings,
    Cache,
    Other,
}

/// The router for every `/v1/inbox/` path. Serve it with
/// `into_make_service_with_connect_info::<SocketAddr>()` so per-address limits see the client.
pub fn router(host: Host, opts: RouterOptions) -> Router {
    let app = App { host, opts };
    let r = |route: Route| {
        any(
            move |State(app): State<App>, req: Request<Body>| async move {
                dispatch(app, req, route).await
            },
        )
    };
    Router::new()
        .route("/v1/inbox/info", r(Route::Info))
        .route("/v1/inbox/pair", r(Route::Pair))
        .route("/v1/inbox/devices", r(Route::Devices))
        .route("/v1/inbox/device", r(Route::Device))
        .route("/v1/inbox/messages", r(Route::Messages))
        .route("/v1/inbox/claim", r(Route::Claim))
        .route("/v1/inbox/release", r(Route::Release))
        .route("/v1/inbox/ack", r(Route::Ack))
        .route("/v1/inbox/settings", r(Route::Settings))
        .route("/v1/inbox/cache", r(Route::Cache))
        .route("/v1/inbox/stream", get(stream_upgrade))
        .route("/v1/inbox/{*rest}", r(Route::Other))
        .with_state(app)
}

async fn stream_upgrade(
    State(app): State<App>,
    headers: HeaderMap,
    ext: axum::http::Extensions,
    upgrade: WebSocketUpgrade,
) -> Response {
    let peer = ext.get::<ConnectInfo<SocketAddr>>().map(|c| c.0);
    let ip = (app.opts.client_ip)(&headers, peer);
    // Sockets that have not authenticated yet are capped per address and in total.
    let Some(guard) = app.host.preauth_enter(&ip) else {
        return cors(error_response(&ApiError {
            status: 429,
            code: "rate-limited",
            retry_after: Some(10),
        }));
    };
    // The socket also counts against the server's own connection limits for as long as it is open.
    let slot = match &app.opts.socket_slot {
        Some(take) => match take(&headers, peer) {
            Some(slot) => Some(slot),
            None => {
                return cors(error_response(&ApiError {
                    status: 429,
                    code: "rate-limited",
                    retry_after: Some(10),
                }));
            }
        },
        None => None,
    };
    upgrade
        .protocols([ws::SUBPROTOCOL])
        .max_message_size(ws::CLIENT_FRAME_MAX)
        .max_frame_size(ws::CLIENT_FRAME_MAX)
        .on_upgrade(move |socket| async move {
            let _slot = slot;
            ws::serve(app.host, socket, guard).await;
        })
}

fn cors(mut resp: Response) -> Response {
    let h = resp.headers_mut();
    h.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    h.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Authorization, Content-Type"),
    );
    h.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, PUT, DELETE"),
    );
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

fn json_response(status: u16, body: &Value) -> Response {
    let mut r = (
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        [(header::CONTENT_TYPE, "application/json")],
        body.to_string(),
    )
        .into_response();
    r.headers_mut().remove(header::CONTENT_LENGTH);
    r
}

fn error_response(e: &ApiError) -> Response {
    let mut r = json_response(e.status, &json!({"error": {"code": e.code}}));
    if let Some(s) = e.retry_after
        && let Ok(v) = HeaderValue::from_str(&s.to_string())
    {
        r.headers_mut().insert(header::RETRY_AFTER, v);
    }
    r
}

fn bearer(headers: &HeaderMap) -> ApiResult<String> {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_owned)
        .ok_or(ApiError::new(401, "unauthorized"))
}

async fn json_body(body: Body) -> ApiResult<Value> {
    let bytes = to_bytes(body, BODY_LIMIT)
        .await
        .map_err(|_| ApiError::new(413, "too-large"))?;
    serde_json::from_slice(&bytes).map_err(|_| ApiError::new(400, "bad-request"))
}

fn bad() -> ApiError {
    ApiError::new(400, "bad-request")
}

fn str_field<'a>(v: &'a Value, key: &str) -> ApiResult<&'a str> {
    v.get(key).and_then(Value::as_str).ok_or_else(bad)
}

fn id_list(v: &Value) -> ApiResult<Vec<String>> {
    v.get("ids")
        .and_then(Value::as_array)
        .ok_or_else(bad)?
        .iter()
        .map(|x| x.as_str().map(str::to_owned).ok_or_else(bad))
        .collect()
}

fn query_param(parts: &Parts, key: &str) -> Option<String> {
    parts.uri.query()?.split('&').find_map(|kv| {
        let (k, v) = kv.split_once('=')?;
        (k == key).then(|| v.to_owned())
    })
}

async fn dispatch(app: App, req: Request<Body>, route: Route) -> Response {
    let (parts, body) = req.into_parts();
    if parts.method == Method::OPTIONS {
        return cors((StatusCode::NO_CONTENT, ()).into_response());
    }
    let peer = parts
        .extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0);
    let ip = (app.opts.client_ip)(&parts.headers, peer);
    match run(&app.host, route, parts, body, ip).await {
        Ok(r) => cors(r),
        Err(e) => cors(error_response(&e)),
    }
}

#[allow(clippy::too_many_lines)]
fn run_sync(
    host: &Host,
    route: Route,
    parts: &Parts,
    body: &ApiResult<Value>,
    ip: &str,
) -> ApiResult<Response> {
    let m = parts.method.clone();
    let ok = |v: &Value| Ok(json_response(200, v));
    let empty = || Ok(cors_none(StatusCode::NO_CONTENT));
    match (route, m) {
        (Route::Info, Method::GET) => ok(&host.info(ip)?),
        (Route::Pair, Method::POST) => {
            let v = body.clone()?;
            let hash = str_field(&v, "tokenHash")?;
            let (code, expires) = host.pair_create(
                ip,
                str_field(&v, "deviceKey")?,
                str_field(&v, "deviceName")?,
                hash,
            )?;
            Ok(json_response(
                201,
                &json!({"code": code, "expires": expires}),
            ))
        }
        (Route::Pair, Method::GET) => ok(&host.pair_status(&bearer(&parts.headers)?)?),
        (Route::Devices, Method::GET) => ok(&host.devices(&bearer(&parts.headers)?)?),
        (Route::Device, Method::DELETE) => {
            host.delete_device(&bearer(&parts.headers)?)?;
            empty()
        }
        (Route::Messages, Method::GET) => {
            let token = bearer(&parts.headers)?;
            let after = query_param(parts, "after")
                .map_or(Ok(0), |s| s.parse::<u64>().map_err(|_| bad()))?;
            let limit = query_param(parts, "limit")
                .map_or(Ok(50), |s| s.parse::<usize>().map_err(|_| bad()))?;
            ok(&host.messages(&token, after, limit)?)
        }
        (Route::Claim, Method::POST) => {
            let token = bearer(&parts.headers)?;
            let v = body.clone()?;
            let force = v.get("force").and_then(Value::as_bool).unwrap_or(false);
            ok(&host.claim(&token, &id_list(&v)?, force)?)
        }
        (Route::Release, Method::POST) => {
            let token = bearer(&parts.headers)?;
            let v = body.clone()?;
            ok(&host.release(&token, &id_list(&v)?)?)
        }
        (Route::Ack, Method::POST) => {
            let token = bearer(&parts.headers)?;
            let v = body.clone()?;
            let acks = v
                .get("acks")
                .and_then(Value::as_array)
                .ok_or_else(bad)?
                .iter()
                .map(|a| {
                    let note = match a.get("note") {
                        None | Some(Value::Null) => None,
                        Some(n) => Some(n.as_str().ok_or_else(bad)?.to_owned()),
                    };
                    Ok((
                        str_field(a, "id")?.to_owned(),
                        str_field(a, "outcome")?.to_owned(),
                        note,
                    ))
                })
                .collect::<ApiResult<Vec<_>>>()?;
            ok(&host.ack(&token, &acks)?)
        }
        (Route::Settings, Method::GET) => ok(&host.settings(&bearer(&parts.headers)?)?),
        (Route::Settings, Method::PUT) => {
            let token = bearer(&parts.headers)?;
            let v = body.clone()?;
            ok(&host.put_settings(&token, str_field(&v, "ask")?)?)
        }
        (Route::Cache, Method::PUT) => {
            let token = bearer(&parts.headers)?;
            let v = body.clone()?;
            let notes = v
                .get("notes")
                .and_then(Value::as_array)
                .ok_or_else(bad)?
                .iter()
                .map(|n| {
                    Ok(CacheNote {
                        id: str_field(n, "id")?.to_owned(),
                        title: str_field(n, "title")?.to_owned(),
                        pinned: n.get("pinned").and_then(Value::as_bool).unwrap_or(false),
                    })
                })
                .collect::<ApiResult<Vec<_>>>()?;
            host.put_cache(&token, notes)?;
            empty()
        }
        (Route::Cache, Method::DELETE) => {
            host.delete_cache(&bearer(&parts.headers)?)?;
            empty()
        }
        _ => Err(ApiError::new(404, "not-found")),
    }
}

/// Reads the body (async), then runs the host call on the blocking pool, where disk waits are allowed.
async fn run(
    host: &Host,
    route: Route,
    parts: Parts,
    body: Body,
    ip: String,
) -> ApiResult<Response> {
    let body = if matches!(parts.method, Method::POST | Method::PUT) {
        json_body(body).await
    } else {
        Ok(Value::Null)
    };
    host.blocking(move |h| run_sync(h, route, &parts, &body, &ip))
        .await?
}

fn cors_none(status: StatusCode) -> Response {
    (status, ()).into_response()
}
