//! Failure and abuse cases: bad keys, storage, allowlist, unauthenticated limits, stream close codes.

mod support;

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use postapad_bot_core::util::token_hash;
use serde_json::{Value, json};
use support::{Env, http};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

const KEY_A: &str = "age18yl3s4zwfu95qlvewdew3t8gft650wynzng9vf6swy76xf3nn5rq8v8vgz";

const ZERO_KEY: &str = "age1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq5cu47z";
const ONE_KEY: &str = "age1qyqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqj7vrya";
const TOK_A: &str = "tokenAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const USER: i64 = 4242;

#[tokio::test]
async fn low_order_device_key_gets_bad_key() {
    let env = Env::start().await;
    for key in [ZERO_KEY, ONE_KEY] {
        let r = http(
            env.addr,
            "POST",
            "/v1/inbox/pair",
            None,
            Some(json!({"deviceKey": key, "deviceName": "x", "tokenHash": token_hash(TOK_A)})),
        )
        .await;
        assert_eq!(
            (r.status, r.body["error"]["code"].as_str()),
            (400, Some("bad-key"))
        );
    }
}

fn files_in(dir: &std::path::Path) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    v.sort();
    v
}

#[tokio::test]
async fn storage_keeps_envelopes_in_their_own_files_and_hashes_codes() {
    let env = Env::start().await;
    let r = http(
        env.addr,
        "POST",
        "/v1/inbox/pair",
        None,
        Some(json!({"deviceKey": KEY_A, "deviceName": "laptop", "tokenHash": token_hash(TOK_A)})),
    )
    .await;
    let code = r.body["code"].as_str().unwrap().replace('-', "");
    // The pairing code is not in the index (only a hash of it), and a repeat shows the same code.
    let index = std::fs::read_to_string(env.dir.path().join("state.json")).unwrap();
    assert!(!index.contains(&code), "pairing code stored in the clear");
    let again = http(
        env.addr,
        "POST",
        "/v1/inbox/pair",
        None,
        Some(json!({"deviceKey": KEY_A, "deviceName": "laptop", "tokenHash": token_hash(TOK_A)})),
    )
    .await;
    assert_eq!(again.body["code"], r.body["code"]);
    env.fake.say(
        USER,
        None,
        &format!("/pair {}", r.body["code"].as_str().unwrap()),
    );
    env.fake.wait_sent(1).await;
    env.fake.say(USER, None, "a secret shopping list");
    env.fake.wait_sent(2).await;
    let dir = env.dir.path().join("state.json.envelopes");
    let files = files_in(&dir);
    assert_eq!(files.len(), 1, "{files:?}");
    assert!(files[0].rsplit('.').next() == Some("env"));
    // The index does not carry the envelope, and nothing on disk holds the text.
    let index = std::fs::read_to_string(env.dir.path().join("state.json")).unwrap();
    assert!(!index.contains("secret shopping"));
    let env_bytes = std::fs::read(dir.join(&files[0])).unwrap();
    assert!(env_bytes.starts_with(b"PPIN"));
    assert!(!String::from_utf8_lossy(&env_bytes).contains("shopping"));
    // Acking removes the file.
    let msgs = env.get("/v1/inbox/messages", TOK_A).await;
    let id = msgs.body["messages"][0]["id"].as_str().unwrap().to_owned();
    env.post(
        "/v1/inbox/ack",
        TOK_A,
        json!({"acks": [{"id": id, "outcome": "discarded"}]}),
    )
    .await;
    assert!(files_in(&dir).is_empty());
}

#[tokio::test]
async fn a_bad_state_file_is_moved_aside_and_the_host_starts() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("state.json"), b"{ this is not json").unwrap();
    let fake = support::FakeTelegram::start().await;
    let cfg = support::config(&fake, dir.path());
    let env = Env::boot(
        fake,
        dir,
        cfg,
        postapad_bot_core::ManualClock::new(1_765_704_600_000),
    )
    .await;
    env.pair(USER, None, KEY_A, "laptop", TOK_A).await;
    let names = files_in(env.dir.path());
    assert!(
        names.iter().any(|n| n.starts_with("state.json.corrupt-")),
        "{names:?}"
    );
}

#[tokio::test]
async fn a_missing_envelope_file_drops_only_that_message() {
    let mut env = Env::start().await;
    env.pair(USER, None, KEY_A, "laptop", TOK_A).await;
    env.fake.say(USER, None, "one");
    env.fake.say(USER, None, "two");
    for _ in 0..500 {
        if env.get_polling("/v1/inbox/messages", TOK_A).await.body["messages"]
            .as_array()
            .unwrap()
            .len()
            == 2
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    env.fake.wait_sent(3).await;
    env.shutdown().await;
    let Env {
        fake, dir, clock, ..
    } = env;
    let envs = dir.path().join("state.json.envelopes");
    let first = files_in(&envs)[0].clone();
    std::fs::remove_file(envs.join(first)).unwrap();
    // A stray file with no index entry goes at the next start.
    std::fs::write(envs.join("01KCFX3Z8Q7W2N4R6T8V0Y2B4D.env"), b"stray").unwrap();
    let cfg = support::config(&fake, dir.path());
    let env2 = Env::boot(fake, dir, cfg, clock).await;
    let r = env2.get("/v1/inbox/messages", TOK_A).await;
    assert_eq!(r.body["messages"].as_array().unwrap().len(), 1);
    assert_eq!(
        files_in(&env2.dir.path().join("state.json.envelopes")).len(),
        1
    );
}

#[tokio::test]
async fn redelivery_after_a_crash_confirms_again() {
    let env = Env::start().await;
    env.pair(USER, None, KEY_A, "laptop", TOK_A).await;
    env.fake.say_with(USER, None, "once", 9000, None);
    env.fake.wait_sent(2).await;
    // Telegram delivers the same message again (the offset was lost in a crash).
    env.fake.say_with(USER, None, "once", 9000, None);
    let sent = env.fake.wait_sent(3).await;
    assert_eq!(sent[2]["text"], "Saved to your inbox.");
    let r = env.get("/v1/inbox/messages", TOK_A).await;
    assert_eq!(r.body["messages"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn allowlist_applies_to_messages_and_api_use() {
    let dir = tempfile::tempdir().unwrap();
    let fake = support::FakeTelegram::start().await;
    let cfg = support::config(&fake, dir.path());
    let clock = postapad_bot_core::ManualClock::new(1_765_704_600_000);
    let mut env = Env::boot(fake, dir, cfg, clock.clone()).await;
    env.pair(USER, None, KEY_A, "laptop", TOK_A).await;
    env.shutdown().await;
    // The operator restricts the bot to someone else; the paired user is out.
    let Env { fake, dir, .. } = env;
    let mut cfg = support::config(&fake, dir.path());
    cfg.allowed_users = vec![1];
    let env2 = Env::boot(fake, dir, cfg, clock).await;
    let r = env2.get("/v1/inbox/messages", TOK_A).await;
    assert_eq!(r.status, 401);
    let before = env2.fake.sent().len();
    env2.fake.say(USER, None, "still here?");
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(env2.fake.sent().len(), before);
    assert!(!env2.host.state_dump().contains("\"queue\":[{"));
}

#[tokio::test]
async fn unknown_tokens_do_not_grow_the_rate_limit_table() {
    let env = Env::start().await;
    for i in 0..50 {
        let r = http(
            env.addr,
            "GET",
            "/v1/inbox/devices",
            Some(&format!("guess{i:040}")),
            None,
        )
        .await;
        assert_eq!(r.status, 401);
        let r = http(
            env.addr,
            "GET",
            "/v1/inbox/pair",
            Some(&format!("guess{i:040}")),
            None,
        )
        .await;
        assert_eq!(r.status, 401);
    }
    assert_eq!(env.host.limit_entries(), 0);
}

#[test]
fn a_full_limit_table_drops_the_oldest_and_keeps_active_limits() {
    let clock = postapad_bot_core::ManualClock::new(1_765_704_600_000);
    let host = postapad_bot_core::Host::with_parts(
        postapad_bot_core::BotConfig::default(),
        std::sync::Arc::new(clock.clone()),
        support::fast_timing(),
    )
    .unwrap();
    // One busy address uses up its 10 `/info` tokens.
    for _ in 0..10 {
        host.info("busy").unwrap();
        clock.advance(1);
    }
    assert!(host.info("busy").is_err());
    // Many other addresses fill the table.
    for i in 0..20_000 {
        host.info(&format!("a{i}")).unwrap();
        clock.advance(1);
    }
    assert!(host.limit_entries() <= 20_000);
    // The table was not reset: a recent address is still limited, and the table keeps most entries.
    let recent = "a19999";
    for _ in 0..9 {
        host.info(recent).unwrap();
    }
    assert!(host.info(recent).is_err());
    assert!(host.limit_entries() > 10_000);
}

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect(env: &Env) -> Result<Ws, tokio_tungstenite::tungstenite::Error> {
    let mut req = format!("ws://{}/v1/inbox/stream", env.addr)
        .into_client_request()
        .unwrap();
    req.headers_mut().insert(
        "sec-websocket-protocol",
        "postapad-inbox.v1".parse().unwrap(),
    );
    tokio_tungstenite::connect_async(req).await.map(|x| x.0)
}

async fn next(ws: &mut Ws) -> Result<Value, u16> {
    loop {
        match tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .expect("stalled")
        {
            Some(Ok(Message::Text(t))) => return Ok(serde_json::from_str(t.as_str()).unwrap()),
            Some(Ok(Message::Close(Some(f)))) => return Err(u16::from(f.code)),
            Some(Ok(Message::Close(None)) | Err(_)) | None => return Err(0),
            Some(Ok(_)) => {}
        }
    }
}

#[tokio::test]
async fn idle_unauthenticated_sockets_are_closed_at_the_deadline() {
    let env = Env::start_with_timing(support::short_stream_timing()).await;
    let mut held = Vec::new();
    for _ in 0..postapad_bot_core::host::MAX_PREAUTH_PER_IP {
        held.push(connect(&env).await.unwrap());
    }
    // Idle ones are closed by the auth deadline (4408) and free their slots.
    for ws in &mut held {
        assert_eq!(next(ws).await.unwrap_err(), 4408);
    }
    for _ in 0..200 {
        if env.host.preauth_count() == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(env.host.preauth_count(), 0);
    assert!(connect(&env).await.is_ok());
}

#[tokio::test]
async fn unauthenticated_sockets_are_capped() {
    let env = Env::start_with(|_| {}).await;
    let mut held = Vec::new();
    for _ in 0..postapad_bot_core::host::MAX_PREAUTH_PER_IP {
        held.push(connect(&env).await.unwrap());
    }
    // The next one from the same address is refused before the upgrade.
    assert!(connect(&env).await.is_err());
    // Closing them frees their slots.
    drop(held);
    for _ in 0..200 {
        if env.host.preauth_count() == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(env.host.preauth_count(), 0);
    assert!(connect(&env).await.is_ok());
}

#[tokio::test]
async fn a_failed_state_write_closes_the_stream_with_a_retryable_code() {
    let env = Env::start().await;
    env.pair(USER, None, KEY_A, "laptop", TOK_A).await;
    env.fake.say(USER, None, "x");
    env.fake.wait_sent(2).await;
    // The poller records the reply and commits the offset after sending; wait for that.
    for _ in 0..500 {
        if env.host.next_offset() >= Some(3) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    // Storage breaks; the next read finds an expired message and has to write, which fails.
    env.host.break_storage_for_test();
    env.clock.advance(31 * 86_400_000);
    let mut ws = connect(&env).await.unwrap();
    ws.send(Message::text(
        json!({"type": "auth", "token": TOK_A}).to_string(),
    ))
    .await
    .unwrap();
    let code = next(&mut ws).await.unwrap_err();
    assert_eq!(
        code, 1011,
        "a server fault must not stop the client for good"
    );
    // Over HTTP the same fault is a 500, not a 401.
    let r = env.get("/v1/inbox/devices", TOK_A).await;
    assert_ne!(r.status, 401);
}

#[tokio::test]
async fn racing_streams_of_one_device_leave_exactly_one() {
    let env = Env::start().await;
    env.pair(USER, None, KEY_A, "laptop", TOK_A).await;
    let mut all = Vec::new();
    for _ in 0..6 {
        let mut ws = connect(&env).await.unwrap();
        ws.send(Message::text(
            json!({"type": "auth", "token": TOK_A}).to_string(),
        ))
        .await
        .unwrap();
        all.push(ws);
    }
    // Every stream but the newest is replaced (4409); exactly one stays open.
    let mut open = 0;
    for ws in &mut all {
        loop {
            match tokio::time::timeout(Duration::from_millis(500), next(ws)).await {
                // The survivor stays open or is only closed by the heartbeat (1000): this test never answers pings.
                Err(_) | Ok(Err(1000)) => {
                    open += 1;
                    break;
                }
                Ok(Err(code)) => {
                    assert_eq!(code, 4409);
                    break;
                }
                Ok(Ok(_)) => {}
            }
        }
    }
    assert_eq!(open, 1);
}
