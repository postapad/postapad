//! Test support: a fake Telegram Bot API server, a small HTTP client and a host harness. No test talks to a
//! real network.
#![allow(dead_code)]

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::extract::{Path, State};
use axum::routing::post;
use http_body_util::{BodyExt, Full};
use hyper::Request;
use hyper::body::Bytes;
use hyper_util::rt::TokioIo;
use postapad_bot_core::config::{BotConfig, ManualClock, Timing};
use postapad_bot_core::{Host, RouterOptions, router, run_poller};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::{Notify, watch};

pub const BOT: &str = "PostapadTestBot";

// ---- fake Telegram ----

#[derive(Default)]
struct FakeState {
    updates: Vec<Value>,
    next_update: i64,
    next_message: i64,
    sent: Vec<Value>,
    fail: u32,
    calls: u32,
}

#[derive(Clone)]
pub struct FakeTelegram {
    state: Arc<Mutex<FakeState>>,
    notify: Arc<Notify>,
    pub addr: SocketAddr,
}

async fn fake_call(
    State(f): State<FakeTelegram>,
    Path((bot, method)): Path<(String, String)>,
    body: Bytes,
) -> (axum::http::StatusCode, axum::Json<Value>) {
    use axum::http::StatusCode;
    let req: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    if bot != "botTESTTOKEN" {
        return (
            StatusCode::UNAUTHORIZED,
            axum::Json(json!({"ok": false, "error_code": 401})),
        );
    }
    {
        let mut s = f.state.lock().unwrap();
        s.calls += 1;
        if s.fail > 0 {
            s.fail -= 1;
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                axum::Json(json!({"ok": false, "error_code": 500})),
            );
        }
    }
    let ok = |r: Value| (StatusCode::OK, axum::Json(json!({"ok": true, "result": r})));
    match method.as_str() {
        "getMe" => ok(json!({"id": 1, "is_bot": true, "username": BOT})),
        "getUpdates" => {
            let offset = req.get("offset").and_then(Value::as_i64).unwrap_or(0);
            let timeout = req.get("timeout").and_then(Value::as_u64).unwrap_or(0);
            let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout * 100);
            loop {
                let notified = f.notify.notified();
                let found: Vec<Value> = {
                    let mut s = f.state.lock().unwrap();
                    s.updates
                        .retain(|u| u["update_id"].as_i64().unwrap_or(0) >= offset);
                    s.updates.clone()
                };
                if !found.is_empty() || tokio::time::Instant::now() >= deadline {
                    return ok(Value::Array(found));
                }
                let _ = tokio::time::timeout_at(deadline, notified).await;
            }
        }
        "sendMessage" => {
            let mut s = f.state.lock().unwrap();
            s.next_message += 1;
            let id = 1_000_000 + s.next_message;
            let mut m = req.clone();
            m["message_id"] = json!(id);
            s.sent.push(m);
            ok(json!({"message_id": id}))
        }
        _ => (
            StatusCode::NOT_FOUND,
            axum::Json(json!({"ok": false, "error_code": 404})),
        ),
    }
}

impl FakeTelegram {
    pub async fn start() -> FakeTelegram {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let f = FakeTelegram {
            state: Arc::default(),
            notify: Arc::default(),
            addr,
        };
        let app = Router::new()
            .route("/{bot}/{method}", post(fake_call))
            .with_state(f.clone());
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        f
    }

    pub fn url(&self) -> String {
        format!("http://{}", self.addr)
    }

    pub fn fail_next(&self, n: u32) {
        self.state.lock().unwrap().fail = n;
    }

    pub fn calls(&self) -> u32 {
        self.state.lock().unwrap().calls
    }

    /// Queues a raw update; the id is assigned. Returns it.
    pub fn push(&self, mut update: Value) -> i64 {
        let mut s = self.state.lock().unwrap();
        s.next_update += 1;
        update["update_id"] = json!(s.next_update);
        s.updates.push(update);
        let id = s.next_update;
        drop(s);
        self.notify.notify_waiters();
        id
    }

    /// A private-chat text message from user `uid`.
    pub fn say(&self, uid: i64, lang: Option<&str>, text: &str) -> i64 {
        let n = self.state.lock().unwrap().next_update;
        self.say_with(uid, lang, text, uid * 1000 + n, None)
    }

    pub fn say_with(
        &self,
        uid: i64,
        lang: Option<&str>,
        text: &str,
        message_id: i64,
        reply_to: Option<Value>,
    ) -> i64 {
        let mut m = json!({
            "message_id": message_id, "date": 1_765_704_598,
            "chat": {"id": uid, "type": "private"},
            "from": {"id": uid, "is_bot": false, "first_name": format!("User{uid}"), "language_code": lang},
            "text": text,
        });
        if let Some(r) = reply_to {
            m["reply_to_message"] = r;
        }
        self.push(json!({"message": m}))
    }

    /// A reply to the bot message `bot_message` (looked up in what the bot sent).
    pub fn reply_to_bot(&self, uid: i64, text: &str, bot_message: i64, message_id: i64) -> i64 {
        let sent = self
            .sent()
            .into_iter()
            .find(|m| m["message_id"] == json!(bot_message))
            .expect("bot message");
        let r = json!({
            "message_id": bot_message, "from": {"id": 1, "is_bot": true, "first_name": "bot"},
            "chat": {"id": uid, "type": "private"},
            "text": sent["text"], "entities": sent["entities"],
        });
        self.say_with(uid, None, text, message_id, Some(r))
    }

    pub fn sent(&self) -> Vec<Value> {
        self.state.lock().unwrap().sent.clone()
    }

    pub async fn wait_sent(&self, n: usize) -> Vec<Value> {
        for _ in 0..1000 {
            let s = self.sent();
            if s.len() >= n {
                return s;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the bot sent {} replies, expected {n}", self.sent().len());
    }
}

// ---- HTTP client ----

pub struct Reply {
    pub status: u16,
    pub headers: hyper::HeaderMap,
    pub body: Value,
}

pub async fn http(
    addr: SocketAddr,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> Reply {
    tokio::time::timeout(
        Duration::from_secs(5),
        http_inner(addr, method, path, token, body),
    )
    .await
    .unwrap_or_else(|_| panic!("{method} {path} timed out"))
}

async fn http_inner(
    addr: SocketAddr,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> Reply {
    let stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .unwrap();
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let mut b = Request::builder()
        .method(method)
        .uri(path)
        .header("host", "test")
        .header("connection", "close");
    if let Some(t) = token {
        b = b.header("authorization", format!("Bearer {t}"));
    }
    let payload = body.map(|v| v.to_string()).unwrap_or_default();
    if !payload.is_empty() {
        b = b.header("content-type", "application/json");
    }
    let resp = sender
        .send_request(b.body(Full::new(Bytes::from(payload))).unwrap())
        .await
        .unwrap();
    let status = resp.status().as_u16();
    let headers = resp.headers().clone();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    Reply {
        status,
        headers,
        body,
    }
}

// ---- harness ----

pub struct Env {
    pub fake: FakeTelegram,
    pub host: Host,
    pub clock: ManualClock,
    pub addr: SocketAddr,
    pub stop: watch::Sender<bool>,
    poller: Option<tokio::task::JoinHandle<()>>,
    pub dir: tempfile::TempDir,
}

pub fn config(fake: &FakeTelegram, dir: &std::path::Path) -> BotConfig {
    BotConfig {
        token: "TESTTOKEN".to_owned(),
        api_base: fake.url(),
        state_path: Some(dir.join("state.json")),
        poll_timeout_secs: 1,
        ..BotConfig::default()
    }
}

pub fn fast_timing() -> Timing {
    Timing {
        // Stream timers are long here: a loaded machine must not close a stream under a test that is not about
        // timers. Tests of the heartbeat and the auth deadline use `short_stream_timing`.
        heartbeat: Duration::from_secs(60),
        auth_timeout: Duration::from_secs(60),
        backoff_base: Duration::from_millis(5),
        backoff_max: Duration::from_millis(40),
        reply_attempts: 4,
        sweep: Duration::from_secs(3600),
    }
}

/// `fast_timing` with a short heartbeat and auth deadline, for the tests that wait for those timers to fire.
pub fn short_stream_timing() -> Timing {
    Timing {
        heartbeat: Duration::from_millis(250),
        auth_timeout: Duration::from_millis(300),
        ..fast_timing()
    }
}

impl Env {
    pub async fn start_with_timing(timing: Timing) -> Env {
        let fake = FakeTelegram::start().await;
        let dir = tempfile::tempdir().unwrap();
        let cfg = config(&fake, dir.path());
        Env::boot_timed(fake, dir, cfg, ManualClock::new(1_765_704_600_000), timing).await
    }

    pub async fn start() -> Env {
        Env::start_with(|_| {}).await
    }

    pub async fn start_with(tweak: impl FnOnce(&mut BotConfig)) -> Env {
        let fake = FakeTelegram::start().await;
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = config(&fake, dir.path());
        tweak(&mut cfg);
        Env::boot(fake, dir, cfg, ManualClock::new(1_765_704_600_000)).await
    }

    pub async fn boot(
        fake: FakeTelegram,
        dir: tempfile::TempDir,
        cfg: BotConfig,
        clock: ManualClock,
    ) -> Env {
        Env::boot_timed(fake, dir, cfg, clock, fast_timing()).await
    }

    pub async fn boot_timed(
        fake: FakeTelegram,
        dir: tempfile::TempDir,
        cfg: BotConfig,
        clock: ManualClock,
        timing: Timing,
    ) -> Env {
        let host = Host::with_parts(cfg.clone(), Arc::new(clock.clone()), timing).unwrap();
        let (stop, rx) = watch::channel(false);
        let api = Arc::new(postapad_bot_core::HttpBotApi::new(
            &cfg.api_base,
            &cfg.token,
        ));
        let poller = tokio::spawn(run_poller(host.clone(), api, rx));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = router(host.clone(), RouterOptions::default());
        tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap();
        });
        Env {
            fake,
            host,
            clock,
            addr,
            stop,
            poller: Some(poller),
            dir,
        }
    }

    /// Stops the poller and waits until it has ended, so a restart on the same state and the same fake
    /// Telegram never has two hosts reading updates.
    pub async fn shutdown(&mut self) {
        let _ = self.stop.send(true);
        if let Some(p) = self.poller.take() {
            let _ = p.await;
        }
    }

    pub async fn get(&self, path: &str, token: &str) -> Reply {
        http(self.addr, "GET", path, Some(token), None).await
    }

    /// A GET for a polling loop. The test clock never moves by itself, so the per-token rate limit would never
    /// refill; every poll moves it on by one refill interval, so polling never uses up the bucket that the
    /// calls after the wait (a stream auth, say) need, and a 429 never ends a wait.
    pub async fn get_polling(&self, path: &str, token: &str) -> Reply {
        loop {
            let r = self.get(path, token).await;
            self.clock.advance(1000);
            if r.status != 429 {
                return r;
            }
        }
    }

    pub async fn post(&self, path: &str, token: &str, body: Value) -> Reply {
        http(self.addr, "POST", path, Some(token), Some(body)).await
    }

    /// Pairs a device (`recipient`, `name`, `token`) with Telegram user `uid` and waits for the bot's answer.
    pub async fn pair(
        &self,
        uid: i64,
        lang: Option<&str>,
        recipient: &str,
        name: &str,
        token: &str,
    ) {
        let before = self.fake.sent().len();
        let r = http(
            self.addr,
            "POST",
            "/v1/inbox/pair",
            None,
            Some(json!({"deviceKey": recipient, "deviceName": name, "tokenHash": postapad_bot_core::util::token_hash(token)})),
        )
        .await;
        assert_eq!(r.status, 201, "{:?}", r.body);
        let code = r.body["code"].as_str().unwrap().to_owned();
        self.fake.say(uid, lang, &format!("/pair {code}"));
        self.fake.wait_sent(before + 1).await;
        let s = self.get("/v1/inbox/pair", token).await;
        assert_eq!(s.body["status"], "paired", "{:?}", s.body);
    }
}
