//! The host end to end: a fake Telegram Bot API on one side, the HTTP and WebSocket API on the other.

mod support;

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use postapad_bot_core::util::token_hash;
use postapad_bot_core::{Host, envelope};
use serde_json::{Value, json};
use support::{Env, Reply, http};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

const ID_A: &str = "AGE-SECRET-KEY-1R4Z4AZ8CZQM6PTHPWKZZ07VUVULRYPD49M4E2F59S05MY8KX6RRSFRSFHT";
const KEY_A: &str = "age18yl3s4zwfu95qlvewdew3t8gft650wynzng9vf6swy76xf3nn5rq8v8vgz";
const ID_B: &str = "AGE-SECRET-KEY-1Y6REEUM4QLTZS6M3CNU4WWQ0SFRH96YR456PV97UYM50P49606TQT3EKAQ";
const KEY_B: &str = "age1szffld2xd3zy6ty5t8gl490vae5pyhj553ezhcyumznmsf8fngzqcgj6qu";
#[allow(dead_code)]
const ID_C: &str = "AGE-SECRET-KEY-1KHMKEA2RJTMQC03C773HXXVKR6MTXLSX28PAPSJCK533P4EVNSCSH6PWSE";
const KEY_C: &str = "age19xaq8z8cpw9s0qywutyjg3qz9xce8kl7m5y2xdurygcf8fv8ty4sw03xgp";
const TOK_A: &str = "tokenAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const TOK_B: &str = "tokenBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const TOK_C: &str = "tokenCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
const USER: i64 = 4242;

fn items(r: &Reply) -> Vec<Value> {
    r.body["messages"].as_array().unwrap().clone()
}

fn open(item: &Value, identity: &str) -> Value {
    let bytes = postapad_bot_core::util::base64_decode(item["envelope"].as_str().unwrap()).unwrap();
    let (_, plain) = envelope::open(&bytes, identity).unwrap();
    serde_json::from_slice(&plain).unwrap()
}

async fn wait_messages(env: &Env, token: &str, n: usize) -> Vec<Value> {
    for _ in 0..1000 {
        let r = env.get_polling("/v1/inbox/messages", token).await;
        if r.status == 200 && items(&r).len() >= n {
            return items(&r);
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("no {n} messages arrived");
}

#[tokio::test]
async fn pairing_message_claim_ack() {
    let env = Env::start().await;
    env.fake.say(USER, None, "hello before pairing");
    env.pair(USER, None, KEY_A, "laptop", TOK_A).await;
    let sent = env.fake.sent();
    assert!(sent[0]["text"].as_str().unwrap().contains("laptop"));
    // The message sent before pairing was ignored; nothing is queued.
    assert!(items(&env.get("/v1/inbox/messages", TOK_A).await).is_empty());

    env.fake
        .say(USER, Some("en"), "/add Shopping\nmilk and eggs");
    let sent = env.fake.wait_sent(2).await;
    let reply = &sent[1];
    assert_eq!(reply["text"], "Saved. It will go to:\n/add Shopping");
    assert_eq!(
        reply["entities"],
        json!([{"type": "code", "offset": 22, "length": 13}])
    );

    let msgs = wait_messages(&env, TOK_A, 1).await;
    let plain = open(&msgs[0], ID_A);
    assert_eq!(plain["text"], "/add Shopping\nmilk and eggs");
    assert_eq!(plain["command"]["target"]["note"], "Shopping");
    assert_eq!(plain["lang"], "en");

    // The host never keeps plaintext.
    let dump = env.host.state_dump();
    for needle in ["milk", "eggs", "Shopping", "hello before"] {
        assert!(!dump.contains(needle), "state dump contains {needle}");
    }

    let id = msgs[0]["id"].as_str().unwrap();
    let c = env
        .post("/v1/inbox/claim", TOK_A, json!({"ids": [id]}))
        .await;
    assert_eq!(c.body["results"][0]["status"], "claimed");
    let c = env
        .post("/v1/inbox/claim", TOK_A, json!({"ids": [id]}))
        .await;
    assert_eq!(c.body["results"][0]["status"], "claimed");
    let a = env
        .post(
            "/v1/inbox/ack",
            TOK_A,
            json!({"acks": [{"id": id, "outcome": "placed", "note": "01NOTE"}]}),
        )
        .await;
    assert_eq!(a.body["results"][0]["status"], "acked");
    let a = env
        .post(
            "/v1/inbox/ack",
            TOK_A,
            json!({"acks": [{"id": id, "outcome": "placed"}]}),
        )
        .await;
    assert_eq!(a.body["results"][0]["status"], "gone");
    assert!(items(&env.get("/v1/inbox/messages", TOK_A).await).is_empty());
}

#[tokio::test]
async fn reply_to_the_bot_carries_target_and_ref() {
    let env = Env::start().await;
    env.pair(USER, None, KEY_A, "laptop", TOK_A).await;
    env.fake.say(USER, None, "/add Weekly sync\nfirst");
    let sent = env.fake.wait_sent(2).await;
    let bot_msg = sent[1]["message_id"].as_i64().unwrap();
    let msgs = wait_messages(&env, TOK_A, 1).await;
    // The reply map needs the confirmation recorded, and the ack gives it the note.
    let id = msgs[0]["id"].as_str().unwrap();
    env.post(
        "/v1/inbox/ack",
        TOK_A,
        json!({"acks": [{"id": id, "outcome": "placed", "note": "01NOTEID"}]}),
    )
    .await;
    env.fake.reply_to_bot(USER, "second thought", bot_msg, 77);
    let msgs = wait_messages(&env, TOK_A, 1).await;
    let plain = open(&msgs[0], ID_A);
    assert_eq!(plain["command"]["kind"], "reply");
    assert_eq!(plain["command"]["target"]["note"], "Weekly sync");
    assert_eq!(plain["command"]["ref"]["message"], id);
    assert_eq!(plain["command"]["ref"]["note"], "01NOTEID");
}

#[tokio::test]
async fn two_devices_claims_and_late_device() {
    let env = Env::start().await;
    env.pair(USER, Some("ko-KR"), KEY_A, "laptop", TOK_A).await;
    env.pair(USER, None, KEY_B, "phone", TOK_B).await;
    env.fake.say(USER, Some("ko"), "우유 사기");
    let sent = env.fake.wait_sent(3).await;
    assert_eq!(sent[2]["text"], "받은 편지함에 저장했습니다.");
    let a = wait_messages(&env, TOK_A, 1).await;
    let b = wait_messages(&env, TOK_B, 1).await;
    assert_eq!(a[0]["id"], b[0]["id"]);
    assert_eq!(open(&a[0], ID_A)["text"], "우유 사기");
    assert_eq!(open(&b[0], ID_B)["text"], "우유 사기");
    // A device paired later gets nothing from before.
    env.pair(USER, None, KEY_C, "tablet", TOK_C).await;
    assert!(items(&env.get("/v1/inbox/messages", TOK_C).await).is_empty());
    let id = a[0]["id"].as_str().unwrap().to_owned();
    let c = env
        .post("/v1/inbox/claim", TOK_C, json!({"ids": [id]}))
        .await;
    assert_eq!(c.body["results"][0]["status"], "gone");

    let c = env
        .post("/v1/inbox/claim", TOK_A, json!({"ids": [id]}))
        .await;
    assert_eq!(c.body["results"][0]["status"], "claimed");
    let c = env
        .post("/v1/inbox/claim", TOK_B, json!({"ids": [id]}))
        .await;
    assert_eq!(c.body["results"][0]["status"], "taken");
    assert_eq!(c.body["results"][0]["by"]["name"], "laptop");
    let a1 = env
        .post(
            "/v1/inbox/ack",
            TOK_B,
            json!({"acks": [{"id": id, "outcome": "discarded"}]}),
        )
        .await;
    assert_eq!(a1.body["results"][0]["status"], "taken");
    let m = wait_messages(&env, TOK_B, 1).await;
    assert_eq!(m[0]["claim"]["name"], "laptop");
    assert_eq!(m[0]["claim"]["self"], false);
    let c = env
        .post(
            "/v1/inbox/claim",
            TOK_B,
            json!({"ids": [id], "force": true}),
        )
        .await;
    assert_eq!(c.body["results"][0]["status"], "claimed");
    let r = env
        .post("/v1/inbox/release", TOK_A, json!({"ids": [id]}))
        .await;
    assert_eq!(r.body["results"][0]["status"], "not-claimed");
    let r = env
        .post("/v1/inbox/release", TOK_B, json!({"ids": [id]}))
        .await;
    assert_eq!(r.body["results"][0]["status"], "released");
    let d = env.get("/v1/inbox/devices", TOK_A).await;
    assert_eq!(d.body["devices"].as_array().unwrap().len(), 3);
}

#[tokio::test]
async fn pairing_rules() {
    let env = Env::start_with(|c| c.allowed_users = vec![USER]).await;
    // Someone not on the allowlist is refused.
    let r = http(
        env.addr,
        "POST",
        "/v1/inbox/pair",
        None,
        Some(json!({"deviceKey": KEY_A, "deviceName": "x", "tokenHash": token_hash(TOK_A)})),
    )
    .await;
    let code = r.body["code"].as_str().unwrap().to_owned();
    // A repeat returns the same code; another key with the same hash is refused.
    let again = http(
        env.addr,
        "POST",
        "/v1/inbox/pair",
        None,
        Some(json!({"deviceKey": KEY_A, "deviceName": "x", "tokenHash": token_hash(TOK_A)})),
    )
    .await;
    assert_eq!(again.body["code"], code);
    let other = http(
        env.addr,
        "POST",
        "/v1/inbox/pair",
        None,
        Some(json!({"deviceKey": KEY_B, "deviceName": "x", "tokenHash": token_hash(TOK_A)})),
    )
    .await;
    assert_eq!(
        (other.status, other.body["error"]["code"].as_str()),
        (400, Some("bad-request"))
    );
    let bad = http(
        env.addr,
        "POST",
        "/v1/inbox/pair",
        None,
        Some(json!({"deviceKey": "age1abc", "deviceName": "x", "tokenHash": token_hash(TOK_B)})),
    )
    .await;
    assert_eq!(
        (bad.status, bad.body["error"]["code"].as_str()),
        (400, Some("bad-key"))
    );
    env.fake.say(999, None, &format!("/pair {code}"));
    let sent = env.fake.wait_sent(1).await;
    assert_eq!(sent[0]["text"], "This bot does not accept new users.");
    let s = env.get("/v1/inbox/pair", TOK_A).await;
    assert_eq!(s.body["status"], "pending");

    // Wrong codes: five replies, then the rate limit, also for a right code.
    for i in 0..5 {
        env.fake.say(USER, None, &format!("/pair ZZZZ-ZZZ{i}"));
    }
    let sent = env.fake.wait_sent(6).await;
    assert!(sent[1..].iter().all(|m| {
        m["text"]
            .as_str()
            .unwrap()
            .starts_with("That code does not work")
    }));
    env.fake.say(USER, None, &format!("/pair {code}"));
    let sent = env.fake.wait_sent(7).await;
    assert_eq!(
        sent[6]["text"],
        "Too many wrong codes. Try again in an hour."
    );
    // An hour later the code has expired (10 minutes).
    env.clock.advance(3_700_000);
    let s = env.get("/v1/inbox/pair", TOK_A).await;
    assert_eq!(
        (s.status, s.body["error"]["code"].as_str()),
        (410, Some("pairing-expired"))
    );
}

#[tokio::test]
async fn unpair_from_telegram_and_http() {
    let env = Env::start().await;
    env.pair(USER, None, KEY_A, "laptop", TOK_A).await;
    env.pair(USER, None, KEY_B, "phone", TOK_B).await;
    env.fake.say(USER, None, "queued for both");
    wait_messages(&env, TOK_B, 1).await;
    env.fake.say(USER, None, "/unpair");
    let sent = env.fake.wait_sent(4).await;
    assert!(sent[3]["text"].as_str().unwrap().contains("laptop"));
    env.fake.say(USER, None, "/unpair laptop");
    env.fake.wait_sent(5).await;
    let r = env.get("/v1/inbox/messages", TOK_A).await;
    assert_eq!(
        (r.status, r.body["error"]["code"].as_str()),
        (401, Some("unauthorized"))
    );
    // The message is still there for the remaining device.
    assert_eq!(items(&env.get("/v1/inbox/messages", TOK_B).await).len(), 1);
    // The last device goes by HTTP: the queue and the user's data go with it; a repeat gets 401.
    let d = http(env.addr, "DELETE", "/v1/inbox/device", Some(TOK_B), None).await;
    assert_eq!(d.status, 204);
    let d = http(env.addr, "DELETE", "/v1/inbox/device", Some(TOK_B), None).await;
    assert_eq!(d.status, 401);
    assert!(!env.host.state_dump().contains("\"queue\":[{"));
    // The user's messages are ignored again.
    env.fake.say(USER, None, "anyone there");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(env.fake.sent().len(), 5);
}

#[tokio::test]
async fn limits_and_filters() {
    let env = Env::start().await;
    env.pair(USER, None, KEY_A, "laptop", TOK_A).await;
    // Same Telegram message twice is queued once.
    env.fake.say_with(USER, None, "once", 5000, None);
    env.fake.say_with(USER, None, "once", 5000, None);
    // Groups are ignored; non-text gets a reply; empty commands get a reply.
    env.fake.push(json!({"message": {"message_id": 1, "date": 1, "chat": {"id": -5, "type": "group"}, "from": {"id": USER, "is_bot": false, "first_name": "x"}, "text": "group text"}}));
    env.fake.push(json!({"message": {"message_id": 2, "date": 1, "chat": {"id": USER, "type": "private"}, "from": {"id": USER, "is_bot": false, "first_name": "x"}}}));
    env.fake.say(USER, None, "/add Shopping");
    let sent = env.fake.wait_sent(5).await;
    // The second copy of the same Telegram message is confirmed again, not queued again.
    assert_eq!(sent[2]["text"], "Saved to your inbox.");
    assert_eq!(sent[3]["text"], "Only text messages can be saved for now.");
    assert!(
        sent[4]["text"]
            .as_str()
            .unwrap()
            .starts_with("Nothing to save")
    );
    assert_eq!(wait_messages(&env, TOK_A, 1).await.len(), 1);
    assert_eq!(env.fake.sent().len(), 5);
    // The queue cap, the duplicate window and the 30 day TTL.
    env.clock.advance(31 * 86_400_000);
    let r = env.get("/v1/inbox/messages", TOK_A).await;
    assert!(items(&r).is_empty());
    assert_eq!(r.body["latest"], 1);
}

#[tokio::test]
async fn state_survives_a_restart() {
    let mut env = Env::start().await;
    env.pair(USER, None, KEY_A, "laptop", TOK_A).await;
    env.fake.say(USER, None, "keep me");
    let before = wait_messages(&env, TOK_A, 1).await;
    env.fake.wait_sent(2).await;
    for _ in 0..200 {
        if env.host.next_offset().is_some_and(|o| o >= 3) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    // The offset in memory is set before its write finishes; restart only on what is on disk.
    env.host.blocking(Host::flush).await.unwrap().unwrap();
    let offset = env.host.next_offset();
    env.shutdown().await;
    let Env {
        fake, dir, clock, ..
    } = env;
    let cfg = support::config(&fake, dir.path());
    let env2 = Env::boot(fake, dir, cfg, clock).await;
    assert!(env2.host.next_offset() >= offset);
    let after = env2.get("/v1/inbox/messages", TOK_A).await;
    assert_eq!(items(&after), before);
    // A new message after the restart gets the next seq.
    env2.fake.say(USER, None, "second");
    let msgs = wait_messages(&env2, TOK_A, 2).await;
    assert_eq!(msgs[1]["seq"], 2);
}

#[tokio::test]
async fn poller_backs_off_and_recovers() {
    let fake = support::FakeTelegram::start().await;
    fake.fail_next(5);
    let dir = tempfile::tempdir().unwrap();
    let cfg = support::config(&fake, dir.path());
    let env = Env::boot(
        fake,
        dir,
        cfg,
        postapad_bot_core::ManualClock::new(1_765_704_600_000),
    )
    .await;
    env.pair(USER, None, KEY_A, "laptop", TOK_A).await;
    assert!(env.fake.calls() > 5);
    assert_eq!(env.host.username(), support::BOT);
}

#[tokio::test]
async fn http_surface() {
    let env = Env::start_with(|c| c.allow_cache = true).await;
    let info = http(env.addr, "GET", "/v1/inbox/info", None, None).await;
    assert_eq!(info.status, 200);
    assert_eq!(info.body["protocol"], 1);
    assert_eq!(info.body["limits"]["envelopeBytes"], 65_536);
    assert_eq!(info.headers["access-control-allow-origin"], "*");
    assert!(
        info.headers
            .get("access-control-allow-credentials")
            .is_none()
    );
    let pre = http(env.addr, "OPTIONS", "/v1/inbox/claim", None, None).await;
    assert_eq!(pre.status, 204);
    assert_eq!(
        pre.headers["access-control-allow-headers"],
        "Authorization, Content-Type"
    );
    assert_eq!(
        pre.headers["access-control-allow-methods"],
        "GET, POST, PUT, DELETE"
    );
    let r = http(env.addr, "GET", "/v1/inbox/nope", None, None).await;
    assert_eq!(
        (r.status, r.body["error"]["code"].as_str()),
        (404, Some("not-found"))
    );
    let r = http(env.addr, "GET", "/v1/inbox/messages", None, None).await;
    assert_eq!(r.status, 401);
    assert_eq!(r.headers["access-control-allow-origin"], "*");
    let r = http(
        env.addr,
        "POST",
        "/v1/inbox/pair",
        None,
        Some(json!({"nope": 1})),
    )
    .await;
    assert_eq!(r.status, 400);
    let big = json!({"deviceKey": KEY_A, "deviceName": "x".repeat(70_000), "tokenHash": "0"});
    let r = http(env.addr, "POST", "/v1/inbox/pair", None, Some(big)).await;
    assert_eq!(
        (r.status, r.body["error"]["code"].as_str()),
        (413, Some("too-large"))
    );

    env.pair(USER, None, KEY_A, "laptop", TOK_A).await;
    let cache = json!({"notes": [{"id": "N1", "title": "Weekly sync", "pinned": true}]});
    let put = http(env.addr, "PUT", "/v1/inbox/cache", Some(TOK_A), Some(cache)).await;
    assert_eq!(put.status, 204);
    assert!(env.host.state_dump().contains("Weekly sync"));
    let del = http(env.addr, "DELETE", "/v1/inbox/cache", Some(TOK_A), None).await;
    assert_eq!(del.status, 204);
    assert!(!env.host.state_dump().contains("Weekly sync"));
    let too_many = json!({"notes": (0..51).map(|i| json!({"id": format!("N{i}"), "title": "t", "pinned": false})).collect::<Vec<_>>()});
    let r = http(
        env.addr,
        "PUT",
        "/v1/inbox/cache",
        Some(TOK_A),
        Some(too_many),
    )
    .await;
    assert_eq!(r.status, 400);
    let s = http(
        env.addr,
        "PUT",
        "/v1/inbox/settings",
        Some(TOK_A),
        Some(json!({"ask": "off"})),
    )
    .await;
    assert_eq!(s.body["ask"], "off");
    // Tokens: a burst of 30 requests, then limited.
    let mut limited = 0;
    for _ in 0..40 {
        if env.get("/v1/inbox/devices", TOK_A).await.status == 429 {
            limited += 1;
        }
    }
    assert!(limited > 0);
}

#[tokio::test]
async fn cache_is_refused_when_the_host_does_not_allow_it() {
    let env = Env::start().await;
    env.pair(USER, None, KEY_A, "laptop", TOK_A).await;
    let put = http(
        env.addr,
        "PUT",
        "/v1/inbox/cache",
        Some(TOK_A),
        Some(json!({"notes": []})),
    )
    .await;
    assert_eq!(
        (put.status, put.body["error"]["code"].as_str()),
        (403, Some("cache-disabled"))
    );
    let s = http(
        env.addr,
        "PUT",
        "/v1/inbox/settings",
        Some(TOK_A),
        Some(json!({"ask": "cache"})),
    )
    .await;
    assert_eq!(s.status, 403);
}

// ---- stream ----

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect(env: &Env) -> Ws {
    let mut req = format!("ws://{}/v1/inbox/stream", env.addr)
        .into_client_request()
        .unwrap();
    req.headers_mut().insert(
        "sec-websocket-protocol",
        "postapad-inbox.v1".parse().unwrap(),
    );
    let (ws, resp) = tokio_tungstenite::connect_async(req).await.unwrap();
    assert_eq!(
        resp.headers()["sec-websocket-protocol"],
        "postapad-inbox.v1"
    );
    ws
}

async fn send(ws: &mut Ws, v: Value) {
    ws.send(Message::text(v.to_string())).await.unwrap();
}

/// The next frame: `Ok(json)` or `Err(close code)`.
async fn next(ws: &mut Ws) -> Result<Value, u16> {
    loop {
        match tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .expect("stream stalled")
        {
            Some(Ok(Message::Text(t))) => return Ok(serde_json::from_str(t.as_str()).unwrap()),
            Some(Ok(Message::Close(Some(f)))) => return Err(u16::from(f.code)),
            Some(Ok(Message::Close(None)) | Err(_)) | None => return Err(0),
            Some(Ok(_)) => {}
        }
    }
}

/// The next frame of `kind`. Host pings that arrive meanwhile are answered like a live client would, so a slow
/// machine cannot let the heartbeat count them as missed and close the stream; a wait for `ping` itself is the
/// caller's to answer (or not).
async fn next_of(ws: &mut Ws, kind: &str) -> Value {
    loop {
        let v = next(ws).await.unwrap_or_else(|c| panic!("closed with {c}"));
        if v["type"] == kind {
            return v;
        }
        if v["type"] == "ping" {
            send(ws, json!({"type": "pong", "t": v["t"]})).await;
        }
    }
}

#[tokio::test]
async fn stream_auth_backlog_resume_and_live_frames() {
    let env = Env::start().await;
    env.pair(USER, None, KEY_A, "laptop", TOK_A).await;
    env.pair(USER, None, KEY_B, "phone", TOK_B).await;
    env.fake.say(USER, None, "one");
    env.fake.say(USER, None, "two");
    wait_messages(&env, TOK_A, 2).await;

    let mut ws = connect(&env).await;
    send(&mut ws, json!({"type": "auth", "token": TOK_A, "after": 1})).await;
    let m = next(&mut ws).await.unwrap();
    assert_eq!(
        (m["type"].as_str(), m["seq"].as_u64()),
        (Some("message"), Some(2))
    );
    assert_eq!(open(&m, ID_A)["text"], "two");
    let ready = next(&mut ws).await.unwrap();
    assert_eq!(
        (ready["type"].as_str(), ready["latest"].as_u64()),
        (Some("ready"), Some(2))
    );

    // Live: a new message, a claim by the other device, a pong to our ping, an ack.
    env.fake.say(USER, None, "three");
    let m = next_of(&mut ws, "message").await;
    assert_eq!(m["seq"], 3);
    let id = m["id"].as_str().unwrap().to_owned();
    env.post("/v1/inbox/claim", TOK_B, json!({"ids": [id]}))
        .await;
    let c = next_of(&mut ws, "claim").await;
    assert_eq!(
        (
            c["id"].as_str(),
            c["claim"]["name"].as_str(),
            c["claim"]["self"].as_bool()
        ),
        (Some(id.as_str()), Some("phone"), Some(false))
    );
    send(&mut ws, json!({"type": "ping", "t": 7})).await;
    assert_eq!(next_of(&mut ws, "pong").await["t"], 7);
    env.post(
        "/v1/inbox/ack",
        TOK_B,
        json!({"acks": [{"id": id, "outcome": "discarded"}]}),
    )
    .await;
    assert_eq!(next_of(&mut ws, "gone").await["ids"][0], id.as_str());

    drop(ws);

    // A second connection of the same device replaces the first.
    let mut first = connect(&env).await;
    send(&mut first, json!({"type": "auth", "token": TOK_A})).await;
    next_of(&mut first, "ready").await;
    let mut second = connect(&env).await;
    send(&mut second, json!({"type": "auth", "token": TOK_A})).await;
    next_of(&mut second, "ready").await;
    loop {
        if let Err(code) = next(&mut first).await {
            assert_eq!(code, 4409);
            break;
        }
    }
}

#[tokio::test]
async fn a_silent_stream_is_closed_by_the_heartbeat() {
    let env = Env::start_with_timing(support::short_stream_timing()).await;
    env.pair(USER, None, KEY_A, "laptop", TOK_A).await;
    let mut ws = connect(&env).await;
    send(&mut ws, json!({"type": "auth", "token": TOK_A})).await;
    next_of(&mut ws, "ready").await;
    // The host pings; answering keeps the stream open, silence closes it.
    let ping = next_of(&mut ws, "ping").await;
    send(&mut ws, json!({"type": "pong", "t": ping["t"]})).await;
    let mut closed = None;
    for _ in 0..50 {
        if let Err(code) = next(&mut ws).await {
            closed = Some(code);
            break;
        }
    }
    assert!(closed.is_some(), "silent stream was not closed");
}

#[tokio::test]
async fn a_stream_without_auth_is_closed_at_the_deadline() {
    let env = Env::start_with_timing(support::short_stream_timing()).await;
    let mut ws = connect(&env).await;
    assert_eq!(next(&mut ws).await.unwrap_err(), 4408);
}

#[tokio::test]
async fn stream_rejects_bad_clients() {
    let env = Env::start().await;
    env.pair(USER, None, KEY_A, "laptop", TOK_A).await;

    let mut ws = connect(&env).await;
    send(&mut ws, json!({"type": "auth", "token": "wrong"})).await;
    assert_eq!(next(&mut ws).await.unwrap_err(), 4401);

    let mut ws = connect(&env).await;
    ws.send(Message::text("not json")).await.unwrap();
    assert_eq!(next(&mut ws).await.unwrap_err(), 4400);

    let mut ws = connect(&env).await;
    send(&mut ws, json!({"type": "auth", "token": TOK_A})).await;
    next_of(&mut ws, "ready").await;
    ws.send(Message::text("x".repeat(5000))).await.unwrap();
    assert_eq!(next(&mut ws).await.unwrap_err(), 1009);

    // A removed device's stream is closed with 4401.
    let mut ws = connect(&env).await;
    send(&mut ws, json!({"type": "auth", "token": TOK_A})).await;
    next_of(&mut ws, "ready").await;
    env.fake.say(USER, None, "/unpair all");
    loop {
        if let Err(code) = next(&mut ws).await {
            assert_eq!(code, 4401);
            break;
        }
    }
}
