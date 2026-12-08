//! `GET /healthz` and `GET /v1/info`: no authentication, no secrets, no vault names.

use std::sync::Arc;

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, header};
use axum::response::{IntoResponse, Response};
use serde_json::json;

use super::{SERVER_API, Shared};

pub(crate) async fn healthz() -> &'static str {
    "ok"
}

/// What a client needs before it opens a link: versions, the server's public Noise key (public by
/// nature; clients pin it) and its fingerprint. A page can read it only from an allowed origin
/// (`server.allowed_origins`): the answer is public, but a stable fingerprint would let any site
/// probe a loopback or LAN server and recognise the person behind it. Requests without an `Origin`
/// header (native apps, `curl`) are answered as before.
pub(crate) async fn info(State(shared): State<Arc<Shared>>, headers: HeaderMap) -> Response {
    let mut res = Json(json!({
        "serverApi": SERVER_API,
        "protocolV": postapad_protocol::session::wire::SESSION_WIRE_V,
        "publicKey": crate::hex(&shared.public),
        "fingerprint": shared.fingerprint,
    }))
    .into_response();
    let h = res.headers_mut();
    h.insert(header::VARY, HeaderValue::from_static("Origin"));
    if let Some(origin) = headers.get(header::ORIGIN)
        && origin
            .to_str()
            .is_ok_and(|o| shared.config.origin_allowed(o))
    {
        // Echo the one origin that asked (never a list).
        h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());
    }
    res
}
