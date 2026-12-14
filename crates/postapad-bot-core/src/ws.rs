//! The live stream (`docs/INBOX.md` section 8).

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use axum::extract::ws::{CloseFrame, Message, WebSocket};
use serde_json::{Value, json};
use tokio::sync::broadcast::error::RecvError;

use crate::host::{ApiError, Host, PreauthGuard};

pub const SUBPROTOCOL: &str = "postapad-inbox.v1";
pub const CLIENT_FRAME_MAX: usize = 4096;
const CLIENT_FRAMES_PER_WINDOW: usize = 10;
const CLIENT_WINDOW: Duration = Duration::from_secs(10);
const BAD_FRAME: u16 = 4400;
const UNAUTHORIZED: u16 = 4401;
const NO_AUTH: u16 = 4408;
const RATE_LIMITED: u16 = 4429;
const TOO_LARGE: u16 = 1009;
const INTERNAL_ERROR: u16 = 1011;

async fn close(socket: &mut WebSocket, code: u16) {
    let _ = socket
        .send(Message::Close(Some(CloseFrame {
            code,
            reason: "".into(),
        })))
        .await;
}

async fn send(socket: &mut WebSocket, v: &Value) -> bool {
    socket
        .send(Message::Text(v.to_string().into()))
        .await
        .is_ok()
}

fn text_json(msg: &Message) -> Option<Value> {
    match msg {
        Message::Text(t) => serde_json::from_str(t.as_str()).ok(),
        _ => None,
    }
}

/// The close code for a failed call: only a real `unauthorized` stops the client for good; a server fault
/// is retryable (1011).
fn code_for(e: &ApiError) -> u16 {
    match e.status {
        401 => UNAUTHORIZED,
        429 => RATE_LIMITED,
        _ => INTERNAL_ERROR,
    }
}

/// Serves one stream until either side closes it. `guard` is the slot of the unauthenticated-socket budget;
/// it is released as soon as the device has authenticated.
pub async fn serve(host: Host, mut socket: WebSocket, guard: PreauthGuard) {
    let timing = host.timing().clone();
    // 1. The first frame is `auth`, within the deadline.
    let first = match tokio::time::timeout(timing.auth_timeout, socket.recv()).await {
        Err(_) => return close(&mut socket, NO_AUTH).await,
        Ok(Some(Ok(m))) => m,
        Ok(_) => return,
    };
    let Some(auth) =
        text_json(&first).filter(|v| v.get("type").and_then(Value::as_str) == Some("auth"))
    else {
        return close(&mut socket, BAD_FRAME).await;
    };
    let (Some(token), after) = (
        auth.get("token").and_then(Value::as_str),
        auth.get("after").map_or(Some(0), Value::as_u64),
    ) else {
        return close(&mut socket, BAD_FRAME).await;
    };
    let Some(after) = after else {
        return close(&mut socket, BAD_FRAME).await;
    };
    // Subscribe before registering as the device's newest stream: a `Replaced` event for a racing newer
    // stream can then never be missed, whatever the scheduling.
    let mut events = host.subscribe();
    let token = token.to_owned();
    let opened = host
        .blocking(move |h| h.stream_open(&token))
        .await
        .and_then(|r| r);
    let (device, generation) = match opened {
        Ok(x) => x,
        Err(e) => return close(&mut socket, code_for(&e)).await,
    };
    drop(guard);
    // 2. Read the backlog after subscribing, so nothing falls between the two. A message that shows up in
    // both is sent once (live frames at or below the last sent seq are dropped).
    let dev = device.clone();
    let backlog = host
        .blocking(move |h| h.stream_backlog(&dev, after))
        .await
        .and_then(|r| r);
    let (backlog, latest) = match backlog {
        Ok(Some(x)) => x,
        Ok(None) => return close(&mut socket, UNAUTHORIZED).await,
        Err(e) => return close(&mut socket, code_for(&e)).await,
    };
    let mut sent_seq = after;
    for item in backlog {
        sent_seq = sent_seq.max(item.get("seq").and_then(Value::as_u64).unwrap_or(0));
        let mut frame = item;
        frame["type"] = json!("message");
        if !send(&mut socket, &frame).await {
            return;
        }
    }
    if !send(&mut socket, &json!({"type": "ready", "latest": latest})).await {
        return;
    }
    // 3. Live frames, client frames and the heartbeat.
    let mut beat = tokio::time::interval_at(
        tokio::time::Instant::now() + timing.heartbeat,
        timing.heartbeat,
    );
    let mut missed = 0u32;
    let mut recent: VecDeque<Instant> = VecDeque::new();
    loop {
        tokio::select! {
            ev = events.recv() => match ev {
                Ok(ev) => {
                    if let crate::host::Event::Message { seq, .. } = &ev
                        && *seq <= sent_seq
                    {
                        continue;
                    }
                    match host.stream_frame(&device, generation, &ev) {
                        Err(code) => return close(&mut socket, code).await,
                        Ok(Some(frame)) => {
                            if let Some(s) = frame.get("seq").and_then(Value::as_u64) {
                                sent_seq = sent_seq.max(s);
                            }
                            if !send(&mut socket, &frame).await {
                                return;
                            }
                        }
                        Ok(None) => {}
                    }
                }
                // Too slow to keep up: the client reconnects and resumes from its last seq.
                Err(RecvError::Lagged(_)) => return close(&mut socket, 1013).await,
                Err(RecvError::Closed) => return close(&mut socket, 1001).await,
            },
            msg = socket.recv() => {
                let msg = match msg {
                    Some(Ok(m)) => m,
                    // The WebSocket layer refuses frames over the cap before we see them.
                    Some(Err(_)) => return close(&mut socket, TOO_LARGE).await,
                    None => return,
                };
                if matches!(msg, Message::Close(_)) {
                    return;
                }
                if matches!(msg, Message::Ping(_) | Message::Pong(_)) {
                    continue;
                }
                let now = Instant::now();
                while recent.front().is_some_and(|t| now.duration_since(*t) > CLIENT_WINDOW) {
                    recent.pop_front();
                }
                recent.push_back(now);
                if recent.len() > CLIENT_FRAMES_PER_WINDOW {
                    return close(&mut socket, RATE_LIMITED).await;
                }
                if matches!(&msg, Message::Text(t) if t.len() > CLIENT_FRAME_MAX) {
                    return close(&mut socket, TOO_LARGE).await;
                }
                let Some(v) = text_json(&msg) else { return close(&mut socket, BAD_FRAME).await };
                match v.get("type").and_then(Value::as_str) {
                    Some("ping") => {
                        if !send(&mut socket, &json!({"type": "pong", "t": v.get("t")})).await {
                            return;
                        }
                    }
                    Some("pong") => missed = 0,
                    Some("auth") => return close(&mut socket, BAD_FRAME).await,
                    _ => {}
                }
            }
            _ = beat.tick() => {
                if missed >= 2 {
                    return close(&mut socket, 1000).await;
                }
                missed += 1;
                if !send(&mut socket, &json!({"type": "ping", "t": host.now_ms()})).await {
                    return;
                }
            }
        }
    }
}
