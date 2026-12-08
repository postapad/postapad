//! The network endpoint end to end, in process: a real server on a loopback port and Rust clients
//! with the same session layers as the app (docs/SERVER.md). Covers authentication, invites, access
//! control, two clients converging on one note, flush-first writes, live role changes, resume and
//! the limits.

use std::net::SocketAddr;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use postapad_crypto::keys::{generate_private_key, public_key};
use postapad_server_core::data::DataDir;
use postapad_server_core::members::Role;
use postapad_server_core::net::Server;
use postapad_server_core::net::client::{Client, ClientError};
use postapad_sync::doc::{NoteDoc, ORIGIN_LOCAL, ORIGIN_REMOTE};
use postapad_sync::frames::{
    AwarenessEntry, SyncFrame, SyncMessageType, decode_awareness_update, decode_frame,
    encode_awareness_frame, encode_frame, split_awareness_frame,
};
use postapad_sync::yrs::StateVector;
use postapad_sync::yrs::updates::decoder::Decode;
use postapad_sync::yrs::updates::encoder::Encode;
use postapad_vault::sha256::hex;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_tungstenite::tungstenite::Message;

const NOTE: &str = "01JF0000000000000000000001";
const FILE: &str = "---\nid: 01JF0000000000000000000001\ntitle: T\n---\nline1\nline2\nline3\n";
const SHORT: Duration = Duration::from_millis(500);

struct Env {
    _tmp: tempfile::TempDir,
    server: Server,
    addr: SocketAddr,
    url: String,
    owner: [u8; 32],
}

fn key() -> [u8; 32] {
    generate_private_key().unwrap()
}

fn pub_hex(private: &[u8; 32]) -> String {
    hex(&public_key(private).unwrap())
}

async fn env_with(config: &str) -> Env {
    let tmp = tempfile::tempdir().unwrap();
    let data = DataDir::init(&tmp.path().canonicalize().unwrap()).unwrap();
    std::fs::write(data.config_path(), config).unwrap();
    // Closed again at once: the server opens it on first use.
    drop(data.create_vault("main").unwrap());
    drop(data.create_vault("other").unwrap());
    let server = Server::open(data).unwrap();
    let owner = key();
    server
        .members()
        .grant(
            &pub_hex(&owner),
            "Owner phone",
            "Owner",
            "main",
            Role::Owner,
            "admin",
            0,
        )
        .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(server.clone().serve(listener));
    Env {
        _tmp: tmp,
        server,
        addr,
        url: format!("ws://{addr}/v1/ws"),
        owner,
    }
}

async fn env() -> Env {
    env_with("").await
}

/// A new device with `role` in `main`.
fn member(env: &Env, role: Role, name: &str) -> [u8; 32] {
    let k = key();
    env.server
        .members()
        .grant(&pub_hex(&k), name, name, "main", role, "owner", 1)
        .unwrap();
    k
}

async fn connect(env: &Env, k: [u8; 32]) -> Client {
    Client::connect(&env.url, k, env.server.public_key())
        .await
        .unwrap()
}

async fn ok(c: &mut Client, method: &str, params: Value) -> Value {
    match c.rpc(method, params).await.unwrap() {
        Ok(v) => v,
        Err(e) => panic!("{method} failed: {e}"),
    }
}

async fn err_code(c: &mut Client, method: &str, params: Value) -> String {
    match c.rpc(method, params).await.unwrap() {
        Ok(v) => panic!("{method} succeeded: {v}"),
        Err(e) => e["code"].as_str().unwrap().to_string(),
    }
}

/// Owner session with `main` open and the test note created.
async fn owner_with_note(env: &Env) -> Client {
    let mut c = connect(env, env.owner).await;
    ok(&mut c, "open", json!({"vault": "main"})).await;
    let created = ok(&mut c, "create", json!({"text": FILE})).await;
    assert_eq!(created["id"], NOTE);
    c
}

async fn opened(env: &Env, k: [u8; 32]) -> Client {
    let mut c = connect(env, k).await;
    ok(&mut c, "open", json!({"vault": "main"})).await;
    c
}

fn sync_frame(bytes: &[u8]) -> SyncFrame {
    decode_frame(bytes).expect("the server sends valid sync frames")
}

/// A guest replica of the note.
struct Guest {
    doc: NoteDoc,
}

impl Guest {
    fn new(client_id: u64) -> Self {
        Guest {
            doc: NoteDoc::new(Some(client_id)),
        }
    }

    fn y(kind: SyncMessageType, payload: Vec<u8>) -> Vec<u8> {
        encode_frame(&SyncFrame::Y {
            note_id: NOTE.into(),
            kind,
            payload,
        })
    }

    /// Subscribes fresh and runs the join (docs/SYNC.md 10.3); returns the `subscribed` access.
    async fn join(&mut self, c: &mut Client) -> Result<u64, String> {
        c.send(
            "sync",
            &encode_frame(&SyncFrame::Subscribe {
                note_id: NOTE.into(),
                lineage: String::new(),
                epoch: 0,
            }),
        )
        .unwrap();
        let mut access = None;
        let mut synced = false;
        while access.is_none() || !synced {
            match sync_frame(&c.recv("sync").await.unwrap()) {
                SyncFrame::Subscribed { access: a, .. } => {
                    access = Some(match a {
                        postapad_sync::policy::Access::Read => 0,
                        postapad_sync::policy::Access::Edit => 1,
                    });
                }
                SyncFrame::Y {
                    kind: SyncMessageType::Step1,
                    payload,
                    ..
                } => {
                    let hub_sv = StateVector::decode_v1(&payload).unwrap();
                    let mine = self.doc.state_vector().encode_v1();
                    c.send("sync", &Self::y(SyncMessageType::Step1, mine))
                        .unwrap();
                    let diff = self.doc.encode_diff_v1(&hub_sv);
                    c.send("sync", &Self::y(SyncMessageType::Step2, diff))
                        .unwrap();
                }
                SyncFrame::Y { payload, .. } => {
                    self.doc.apply_update(&payload, ORIGIN_REMOTE).unwrap();
                    synced = true;
                }
                SyncFrame::Refused { reason, .. } => return Err(reason),
                _ => {}
            }
        }
        Ok(access.unwrap_or(0))
    }

    /// Types `text` at body index `index` and sends the update.
    async fn type_at(&mut self, c: &mut Client, index: u32, text: &str) {
        let update = self
            .doc
            .insert_body(index, text, ORIGIN_LOCAL)
            .unwrap()
            .unwrap();
        c.send("sync", &Self::y(SyncMessageType::Update, update))
            .unwrap();
        // Another client may be the one that waits for it.
        c.flush().await;
    }

    /// Applies incoming frames until `done` holds; returns any refusal reason seen.
    async fn until(
        &mut self,
        c: &mut Client,
        done: impl Fn(&NoteDoc) -> bool,
    ) -> Result<(), String> {
        while !done(&self.doc) {
            match sync_frame(&c.recv("sync").await.map_err(|e| e.to_string())?) {
                SyncFrame::Y { payload, kind, .. } if kind != SyncMessageType::Step1 => {
                    self.doc.apply_update(&payload, ORIGIN_REMOTE).unwrap();
                }
                SyncFrame::Refused { reason, .. } => return Err(reason),
                _ => {}
            }
        }
        Ok(())
    }

    /// The next refusal on the sync channel (other frames are applied).
    async fn refusal(&mut self, c: &mut Client) -> String {
        loop {
            match sync_frame(&c.recv("sync").await.unwrap()) {
                SyncFrame::Refused { reason, .. } => return reason,
                SyncFrame::Y { payload, kind, .. } if kind != SyncMessageType::Step1 => {
                    self.doc.apply_update(&payload, ORIGIN_REMOTE).unwrap();
                }
                _ => {}
            }
        }
    }
}

async fn read_text(c: &mut Client) -> (String, String) {
    let r = ok(c, "read", json!({"id": NOTE})).await;
    (
        r["text"].as_str().unwrap().to_string(),
        r["rev"].as_str().unwrap().to_string(),
    )
}

// ---- info, opening, authentication ----

async fn http_get(addr: SocketAddr, path: &str) -> String {
    let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
    s.write_all(format!("GET {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n").as_bytes())
        .await
        .unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).await.unwrap();
    out
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn info_and_health_carry_no_secrets() {
    let env = env().await;
    let health = http_get(env.addr, "/healthz").await;
    assert!(health.starts_with("HTTP/1.1 200") && health.ends_with("ok"));
    let info = http_get(env.addr, "/v1/info").await;
    // Without an `Origin` header (native clients, curl) there is no cross-origin permission.
    let head = info.split("\r\n\r\n").next().unwrap().to_ascii_lowercase();
    assert!(!head.contains("access-control-allow-origin"), "{head}");
    assert!(
        head.lines().any(|l| l.trim_end() == "vary: origin"),
        "{head}"
    );
    let body: Value = serde_json::from_str(info.split("\r\n\r\n").nth(1).unwrap()).unwrap();
    assert_eq!(body["serverApi"], 1);
    assert_eq!(body["protocolV"], 1);
    assert_eq!(body["publicKey"], hex(&env.server.public_key()));
    assert_eq!(body["fingerprint"], env.server.fingerprint());
    let keys: Vec<&String> = body.as_object().unwrap().keys().collect();
    assert_eq!(keys.len(), 4, "nothing else: {keys:?}");
    for secret in ["main", "other", "Owner"] {
        assert!(!info.contains(secret), "{secret} leaked");
    }
    let private = std::fs::read(env.server.data().keys_dir().join("server.key")).unwrap();
    assert!(!info.contains(&hex(&private)));
}

async fn http_get_from(addr: SocketAddr, path: &str, origin: &str) -> String {
    let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
    s.write_all(
        format!("GET {path} HTTP/1.1\r\nHost: x\r\nOrigin: {origin}\r\nConnection: close\r\n\r\n")
            .as_bytes(),
    )
    .await
    .unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).await.unwrap();
    out.to_ascii_lowercase()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn info_is_readable_from_allowed_origins_only() {
    let env = env().await;
    // The server listens on loopback: the app's origins and local pages are allowed.
    for ok in [
        "app://postapad",
        "https://postapad.isaack.dev",
        "http://localhost:4173",
        "http://127.0.0.1:5173",
    ] {
        let r = http_get_from(env.addr, "/v1/info", ok).await;
        assert!(
            r.lines().any(|l| l.trim_end()
                == format!("access-control-allow-origin: {ok}").to_ascii_lowercase()),
            "{ok}: {r}"
        );
        assert!(r.contains("vary: origin"));
    }
    for no in [
        "https://evil.example",
        "null",
        "http://localhost.evil.example",
    ] {
        let r = http_get_from(env.addr, "/v1/info", no).await;
        assert!(!r.contains("access-control-allow-origin"), "{no}: {r}");
    }
    // Beyond loopback no page of a local development server is let in; the listed origin is.
    let env = env_with("[server]\nallowed_origins = [\"https://notes.example.com\"]\n").await;
    let r = http_get_from(env.addr, "/v1/info", "https://notes.example.com").await;
    assert!(r.contains("access-control-allow-origin: https://notes.example.com"));
    let r = http_get_from(env.addr, "/v1/info", "app://postapad").await;
    assert!(!r.contains("access-control-allow-origin"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_websocket_upgrade_from_another_origin_is_refused() {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    let env = env().await;
    let with_origin = |origin: &str| {
        let mut req = env.url.as_str().into_client_request().unwrap();
        req.headers_mut().insert("origin", origin.parse().unwrap());
        req
    };
    for bad in ["https://evil.example", "null"] {
        let r = tokio_tungstenite::connect_async(with_origin(bad)).await;
        match r {
            Err(tokio_tungstenite::tungstenite::Error::Http(res)) => {
                assert_eq!(res.status().as_u16(), 403, "{bad}");
            }
            other => panic!("{bad}: expected a refusal, got {:?}", other.map(|_| ())),
        }
    }
    // The refused pages used up no invite attempt and no slot.
    for ok in ["app://postapad", "http://localhost:4173"] {
        let (mut ws, _) = tokio_tungstenite::connect_async(with_origin(ok))
            .await
            .unwrap();
        ws.send(Message::text("not json")).await.unwrap();
        assert!(matches!(ws.next().await, Some(Ok(Message::Close(_)))));
    }
    // Native clients send no `Origin` at all and still connect.
    let c = connect(&env, env.owner).await;
    c.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_link_that_is_silent_after_the_handshake_is_cut_off() {
    use postapad_protocol::session::{SecureAction, SecureConfig, SecureLink, is_initiator};
    let env = env().await;
    let (mut ws, _) = tokio_tungstenite::connect_async(env.url.as_str())
        .await
        .unwrap();
    let me = public_key(&env.owner).unwrap();
    ws.send(Message::text(
        json!({"t": "hello", "v": 1, "key": hex(&me)}).to_string(),
    ))
    .await
    .unwrap();
    let hs = postapad_crypto::Handshake::session(
        is_initiator(&me, &env.server.public_key()),
        &env.owner,
        &env.server.public_key(),
    )
    .unwrap();
    let mut secure = SecureLink::new(hs, SecureConfig::default());
    secure.start(0);
    let started = std::time::Instant::now();
    let mut opened = false;
    let code = loop {
        for a in secure.drain() {
            match a {
                SecureAction::Send(b) => ws.send(Message::binary(b)).await.unwrap(),
                SecureAction::Open => opened = true,
                _ => {}
            }
        }
        match tokio::time::timeout(Duration::from_secs(30), ws.next()).await {
            Ok(Some(Ok(Message::Binary(b)))) => secure.receive(&b),
            Ok(Some(Ok(Message::Close(f)))) => break f.map(|f| u16::from(f.code)),
            Ok(Some(Ok(_))) => {}
            Ok(_) => break None,
            Err(late) => panic!("the link was never cut off: {late}"),
        }
    };
    assert!(
        opened,
        "the secure link opened; only the session hello is missing"
    );
    assert!(code.is_none() || code == Some(4408), "{code:?}");
    assert!(
        started.elapsed() < Duration::from_secs(20),
        "one overall deadline of about 12 s, got {:?}",
        started.elapsed()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_member_connects_and_an_unknown_device_is_refused() {
    let env = env().await;
    let mut c = connect(&env, env.owner).await;
    let hello = ok(&mut c, "hello", json!({})).await;
    assert_eq!(hello["invite"], false);
    assert_eq!(hello["vaults"], json!([{"id": "main", "role": "owner"}]));
    assert_eq!(hello["fingerprint"], env.server.fingerprint());
    assert_eq!(hello["maxMessageBytes"], 1 << 20);
    let stranger = Client::connect(&env.url, key(), env.server.public_key()).await;
    assert!(matches!(
        stranger,
        Err(ClientError::Closed { code: 4401, .. })
    ));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_client_that_expects_another_server_key_cannot_connect() {
    let env = env().await;
    let wrong_server = public_key(&key()).unwrap();
    assert!(
        Client::connect(&env.url, env.owner, wrong_server)
            .await
            .is_err()
    );
    // The invite handshake is bound to the server key as well.
    assert!(
        Client::connect_invite(&env.url, key(), wrong_server)
            .await
            .is_err()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_bad_opening_message_closes_the_link() {
    let env = env().await;
    for first in [
        Message::text("{\"t\":\"hello\",\"v\":2,\"invite\":true}"),
        Message::text("not json"),
        Message::binary(vec![1, 0, 0]),
    ] {
        let (mut ws, _) = tokio_tungstenite::connect_async(env.url.as_str())
            .await
            .unwrap();
        ws.send(first).await.unwrap();
        match ws.next().await {
            Some(Ok(Message::Close(Some(f)))) => assert_eq!(u16::from(f.code), 4400),
            other => panic!("expected a close, got {other:?}"),
        }
    }
}

// ---- invites ----

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_invite_is_redeemed_once_and_makes_a_member() {
    let env = env().await;
    let mut owner = opened(&env, env.owner).await;
    let invite = ok(&mut owner, "invites.create", json!({"role": "editor"})).await;
    let code = invite["code"].as_str().unwrap().to_string();
    assert_eq!(invite["fingerprint"], env.server.fingerprint());

    // A wrong code ends the invite session.
    let device = key();
    let mut guess = Client::connect_invite(&env.url, device, env.server.public_key())
        .await
        .unwrap();
    assert_eq!(
        err_code(
            &mut guess,
            "redeem",
            json!({"code": "AAAAA-AAAAA", "name": "x"})
        )
        .await,
        "invite-rejected"
    );
    assert!(guess.rpc("hello", json!({})).await.is_err());

    let mut inv = Client::connect_invite(&env.url, device, env.server.public_key())
        .await
        .unwrap();
    assert_eq!(ok(&mut inv, "hello", json!({})).await["invite"], true);
    assert_eq!(
        err_code(&mut inv, "open", json!({"vault": "main"})).await,
        "not-allowed"
    );
    assert_eq!(err_code(&mut inv, "list", json!({})).await, "not-allowed");
    let r = ok(
        &mut inv,
        "redeem",
        json!({"code": code.to_lowercase(), "name": "Ann laptop", "person": "Ann"}),
    )
    .await;
    assert_eq!(r["vaults"], json!({"main": "editor"}));
    let opened = ok(&mut inv, "open", json!({"vault": "main"})).await;
    assert_eq!(opened["role"], "editor");

    // The code is used up; the new member connects with its key from now on.
    let mut again = Client::connect_invite(&env.url, key(), env.server.public_key())
        .await
        .unwrap();
    assert_eq!(
        err_code(&mut again, "redeem", json!({"code": code, "name": "Eve"})).await,
        "invite-rejected"
    );
    let mut member = connect(&env, device).await;
    assert_eq!(
        ok(&mut member, "hello", json!({})).await["vaults"],
        json!([{"id": "main", "role": "editor"}])
    );
    // The owner sees the invite as used, without secrets.
    let list = ok(&mut owner, "invites.list", json!({})).await;
    assert!(list[0]["usedAt"].is_i64());
    assert!(list[0].get("salt").is_none() && list[0].get("mac").is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn invite_attempts_per_address_are_limited() {
    let env = env_with("[limits]\ninvite_attempts_per_hour = 2\n").await;
    for _ in 0..2 {
        Client::connect_invite(&env.url, key(), env.server.public_key())
            .await
            .unwrap();
    }
    let third = Client::connect_invite(&env.url, key(), env.server.public_key()).await;
    assert!(matches!(third, Err(ClientError::Closed { code: 4429, .. })));
}

// ---- access control ----

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn roles_and_policy_are_checked_at_every_entry_point() {
    let env = env().await;
    let mut owner = owner_with_note(&env).await;
    let (_, rev) = read_text(&mut owner).await;

    let mut viewer = connect(&env, member(&env, Role::Viewer, "Vic")).await;
    assert_eq!(err_code(&mut viewer, "list", json!({})).await, "no-vault");
    assert_eq!(
        err_code(&mut viewer, "open", json!({"vault": "other"})).await,
        "denied"
    );
    ok(&mut viewer, "open", json!({"vault": "main"})).await;
    ok(&mut viewer, "list", json!({})).await;
    read_text(&mut viewer).await;
    assert_eq!(
        err_code(
            &mut viewer,
            "write",
            json!({"id": NOTE, "text": "x", "expectedRev": rev})
        )
        .await,
        "denied"
    );
    assert_eq!(
        err_code(&mut viewer, "trash", json!({"id": NOTE})).await,
        "denied"
    );
    for desktop_only in ["listForeign", "verify", "$hello", "$locate"] {
        assert_eq!(
            err_code(&mut viewer, desktop_only, json!({})).await,
            "unknown-method"
        );
    }
    // Live sync: a viewer reads but its updates are refused and never reach the file.
    let mut g = Guest::new(500);
    assert_eq!(g.join(&mut viewer).await, Ok(0));
    g.type_at(&mut viewer, 0, "forged ").await;
    assert_eq!(g.refusal(&mut viewer).await, "role-viewer");
    assert_eq!(read_text(&mut owner).await.0, FILE);

    let mut editor = opened(&env, member(&env, Role::Editor, "Ed")).await;
    assert_eq!(
        err_code(&mut editor, "members.list", json!({})).await,
        "denied"
    );
    assert_eq!(
        err_code(&mut editor, "invites.create", json!({"role": "owner"})).await,
        "denied"
    );
    assert_eq!(
        err_code(&mut editor, "purge", json!({"id": NOTE})).await,
        "denied"
    );
    // Only owners change the policy; a blocked note refuses editors but not owners.
    editor
        .send(
            "policy",
            br#"{"t":"block","noteId":"01JF0000000000000000000001","blocked":true}"#,
        )
        .unwrap();
    let e: Value = serde_json::from_slice(&editor.recv("policy").await.unwrap()).unwrap();
    assert_eq!(
        (e["t"].as_str(), e["reason"].as_str()),
        (Some("error"), Some("not-owner"))
    );
    assert_eq!(e["noteId"], "01JF0000000000000000000001");
    owner
        .send(
            "policy",
            br#"{"t":"block","noteId":"01jf0000000000000000000001","blocked":true}"#,
        )
        .unwrap();
    owner.settle(SHORT).await;
    assert_eq!(
        err_code(
            &mut editor,
            "write",
            json!({"id": NOTE, "text": FILE.replace("line1", "x"), "expectedRev": rev})
        )
        .await,
        "denied"
    );
    let mut ge = Guest::new(501);
    assert_eq!(ge.join(&mut editor).await, Ok(0), "blocked: read access");
    ge.type_at(&mut editor, 0, "no ").await;
    assert_eq!(ge.refusal(&mut editor).await, "policy-blocked");
    ok(
        &mut owner,
        "write",
        json!({"id": NOTE, "text": FILE.replace("line1", "owner"), "expectedRev": rev}),
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_role_change_and_a_removal_apply_to_live_sessions() {
    let env = env().await;
    let mut owner = owner_with_note(&env).await;
    let ed_key = member(&env, Role::Editor, "Ed");
    let mut editor = opened(&env, ed_key).await;
    let mut g = Guest::new(600);
    assert_eq!(g.join(&mut editor).await, Ok(1));
    let ed_id = ok(&mut editor, "hello", json!({})).await["deviceId"].clone();

    ok(
        &mut owner,
        "members.setRole",
        json!({"deviceId": ed_id, "role": "viewer"}),
    )
    .await;
    // The hub sends the effective policy again: read access now.
    loop {
        let m: Value = serde_json::from_slice(&editor.recv("policy").await.unwrap()).unwrap();
        if m["t"] == "state" && m["access"] == "read" {
            break;
        }
    }
    g.type_at(&mut editor, 0, "late ").await;
    assert_eq!(g.refusal(&mut editor).await, "role-viewer");
    let (_, rev) = read_text(&mut owner).await;
    assert_eq!(
        err_code(
            &mut editor,
            "write",
            json!({"id": NOTE, "text": "x", "expectedRev": rev})
        )
        .await,
        "denied"
    );

    // The last owner cannot be demoted; removal ends the editor's session.
    let me = ok(&mut owner, "hello", json!({})).await["deviceId"].clone();
    assert_eq!(
        err_code(
            &mut owner,
            "members.setRole",
            json!({"deviceId": me, "role": "editor"})
        )
        .await,
        "last-owner"
    );
    ok(&mut owner, "members.remove", json!({"deviceId": ed_id})).await;
    // Storage events may still be queued; the session ends after them.
    let end = loop {
        match editor.recv_within("rpc", Duration::from_secs(5)).await {
            Ok(_) => {}
            Err(e) => break e,
        }
    };
    assert!(
        matches!(
            end,
            ClientError::Closed { code: 4403, .. } | ClientError::SessionClosed(_)
        ),
        "{end:?}"
    );
    assert!(matches!(
        Client::connect(&env.url, ed_key, env.server.public_key()).await,
        Err(ClientError::Closed { code: 4401, .. })
    ));
}

// ---- live sync ----

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_clients_converge_on_one_note_and_the_file_follows() {
    let env = env().await;
    let mut owner = owner_with_note(&env).await;
    let mut editor = opened(&env, member(&env, Role::Editor, "Ed")).await;
    let mut a = Guest::new(700);
    let mut b = Guest::new(701);
    assert_eq!(a.join(&mut owner).await, Ok(1));
    assert_eq!(b.join(&mut editor).await, Ok(1));
    assert_eq!(a.doc.materialize(), FILE);
    assert_eq!(b.doc.materialize(), FILE);

    // Concurrent edits at the same place and elsewhere.
    a.type_at(&mut owner, 0, "A1 ").await;
    b.type_at(&mut editor, 0, "B1 ").await;
    b.type_at(&mut editor, 6, "B2").await;
    a.type_at(&mut owner, 3, "A2").await;
    let has_all = |d: &NoteDoc| {
        let t = d.body();
        ["A1", "A2", "B1", "B2"].iter().all(|s| t.contains(s))
    };
    a.until(&mut owner, has_all).await.unwrap();
    b.until(&mut editor, has_all).await.unwrap();
    assert_eq!(a.doc.materialize(), b.doc.materialize());

    // The hub wrote the same bytes to the vault (flushed before this read).
    let (text, _) = read_text(&mut editor).await;
    assert_eq!(text, a.doc.materialize());
    // Its CRDT state is kept outside the vault.
    let ydocs = env.server.data().state_dir("main").unwrap().join("ydocs");
    assert!(std::fs::read_dir(&ydocs).unwrap().count() >= 1);

    // Awareness: the hub stamps the sender's identity over what it claims.
    let claim = AwarenessEntry {
        client: 700,
        clock: 1,
        json: r#"{"user":{"deviceId":"forged","name":"Mallory","color":"red"},"cursor":null,"typing":true}"#.into(),
    };
    owner
        .send("awareness", &encode_awareness_frame(NOTE, &[claim]))
        .unwrap();
    owner.flush().await;
    let got = editor.recv("awareness").await.unwrap();
    let (note, update) = split_awareness_frame(&got).unwrap();
    assert_eq!(note, NOTE);
    let entries = decode_awareness_update(update).unwrap();
    let state: Value = serde_json::from_str(&entries[0].json).unwrap();
    let owner_id = ok(&mut owner, "hello", json!({})).await["deviceId"].clone();
    assert_eq!(state["user"]["deviceId"], owner_id);
    assert_eq!(state["user"]["name"], "Owner phone");
    assert_eq!(state["user"]["color"], "red");
}

/// The next `policy` message of type `t` (others are skipped).
async fn next_policy(c: &mut Client, t: &str) -> Value {
    loop {
        let m: Value = serde_json::from_slice(&c.recv("policy").await.unwrap()).unwrap();
        if m["t"] == t {
            return m;
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn exclusive_handover_asks_the_holder_through_the_hub() {
    let env = env().await;
    let mut owner = owner_with_note(&env).await;
    let mut editor = opened(&env, member(&env, Role::Editor, "Ed")).await;
    let mut a = Guest::new(800);
    let mut b = Guest::new(801);
    assert_eq!(a.join(&mut owner).await, Ok(1));
    assert_eq!(b.join(&mut editor).await, Ok(1));
    let owner_id = ok(&mut owner, "hello", json!({})).await["deviceId"].clone();
    let ed_id = ok(&mut editor, "hello", json!({})).await["deviceId"].clone();

    owner
        .send("policy", br#"{"t":"set-mode","mode":"exclusive"}"#)
        .unwrap();
    owner.flush().await;
    // The owner holds the note; the editor reads.
    loop {
        let m = next_policy(&mut editor, "state").await;
        if m["mode"] == "exclusive" {
            assert_eq!((&m["access"], &m["editor"]), (&json!("read"), &owner_id));
            break;
        }
    }
    let request =
        |id: &str| format!(r#"{{"t":"takeover-request","noteId":"{NOTE}","requestId":"{id}"}}"#);
    editor.send("policy", request("r1").as_bytes()).unwrap();
    editor.send("policy", request("r2").as_bytes()).unwrap();
    // The newer request replaces the older, which is answered "not granted".
    let replaced = next_policy(&mut editor, "takeover-result").await;
    assert_eq!(
        (&replaced["requestId"], &replaced["granted"]),
        (&json!("r1"), &json!(false))
    );
    let mut ask = next_policy(&mut owner, "takeover-ask").await;
    if ask["requestId"] == "r1" {
        ask = next_policy(&mut owner, "takeover-ask").await;
    }
    assert_eq!(ask["requestId"], "r2");
    assert_eq!(ask["from"]["deviceId"], ed_id);
    assert_eq!(ask["from"]["name"], "Ed");

    // The holder decides: the stale answer changes nothing, the current one hands over.
    let answer = |id: &str| {
        format!(r#"{{"t":"takeover-answer","noteId":"{NOTE}","requestId":"{id}","accept":true}}"#)
    };
    owner.send("policy", answer("r1").as_bytes()).unwrap();
    owner.send("policy", answer("r2").as_bytes()).unwrap();
    owner.flush().await;
    let granted = next_policy(&mut editor, "takeover-result").await;
    assert_eq!(
        (&granted["requestId"], &granted["granted"]),
        (&json!("r2"), &json!(true))
    );
    let state = next_policy(&mut editor, "state").await;
    assert_eq!(
        (&state["access"], &state["editor"]),
        (&json!("edit"), &ed_id)
    );
    b.type_at(&mut editor, 0, "mine ").await;
    a.until(&mut owner, |d| d.body().starts_with("mine "))
        .await
        .unwrap();
    // The former holder now reads.
    a.type_at(&mut owner, 0, "no ").await;
    assert_eq!(a.refusal(&mut owner).await, "policy-exclusive");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_calls_are_refused_as_a_whole_while_a_note_in_them_is_blocked() {
    let env = env().await;
    let mut owner = owner_with_note(&env).await;
    let (_, rev) = read_text(&mut owner).await;
    ok(&mut owner, "createGroup", json!({"path": "team"})).await;
    ok(
        &mut owner,
        "move",
        json!({"id": NOTE, "group": "team", "expectedRev": rev}),
    )
    .await;
    let mut editor = opened(&env, member(&env, Role::Editor, "Ed")).await;
    let block = |blocked: bool| {
        format!(r#"{{"t":"block","noteId":"{NOTE}","blocked":{blocked}}}"#).into_bytes()
    };
    owner.send("policy", &block(true)).unwrap();
    owner.settle(SHORT).await;
    // Neither call touches a note by name, yet both are refused: nothing is moved or trashed.
    assert_eq!(
        err_code(&mut editor, "trashGroup", json!({"path": "team"})).await,
        "denied"
    );
    assert_eq!(
        err_code(
            &mut editor,
            "renameGroup",
            json!({"from": "team", "to": "crew"})
        )
        .await,
        "denied"
    );
    let still = ok(&mut editor, "read", json!({"id": NOTE})).await;
    assert_eq!(still["group"], "team");
    assert!(still["trashedAt"].is_null());
    // Owners may; and once the block is lifted an editor may again.
    ok(
        &mut owner,
        "renameGroup",
        json!({"from": "team", "to": "crew"}),
    )
    .await;
    owner.send("policy", &block(false)).unwrap();
    owner.settle(SHORT).await;
    ok(&mut editor, "trashGroup", json!({"path": "crew"})).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn storage_calls_see_live_edits_first_and_rebase_the_hub() {
    let env = env().await;
    let mut owner = owner_with_note(&env).await;
    let (_, rev_before) = read_text(&mut owner).await;
    let mut editor = opened(&env, member(&env, Role::Editor, "Ed")).await;
    let mut a = Guest::new(800);
    let mut b = Guest::new(801);
    a.join(&mut owner).await.unwrap();
    b.join(&mut editor).await.unwrap();

    // A live edit reaches the other guest, so the hub applied it ...
    b.type_at(&mut editor, 0, "live ").await;
    a.until(&mut owner, |d| d.body().starts_with("live "))
        .await
        .unwrap();
    // ... and a storage call after it sees it on disk (the hub flushes before any call).
    let (text, rev) = read_text(&mut owner).await;
    assert!(text.contains("live line1"), "{text}");
    assert_ne!(rev, rev_before);
    // A write based on the old revision is a conflict, never a silent overwrite.
    assert_eq!(
        err_code(
            &mut owner,
            "write",
            json!({"id": NOTE, "text": FILE.replace("line3", "stale"), "expectedRev": rev_before})
        )
        .await,
        "conflict"
    );
    // A write on the current revision becomes an external change: every guest gets it.
    let next = text.replace("line3", "from rpc");
    ok(
        &mut owner,
        "write",
        json!({"id": NOTE, "text": next, "expectedRev": rev}),
    )
    .await;
    b.until(&mut editor, |d| d.body().contains("from rpc"))
        .await
        .unwrap();
    assert_eq!(b.doc.materialize(), next);
    // Editing on goes on top of the rebased text.
    b.type_at(&mut editor, 0, ">").await;
    a.until(&mut owner, |d| d.body().starts_with(">live"))
        .await
        .unwrap();
    assert_eq!(read_text(&mut owner).await.0, a.doc.materialize());

    // Trashing the note ends its live session.
    let (_, rev) = read_text(&mut owner).await;
    ok(&mut owner, "trash", json!({"id": NOTE, "expectedRev": rev})).await;
    assert_eq!(b.refusal(&mut editor).await, "unknown-note");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_unknown_or_unsubscribed_note_is_refused() {
    let env = env().await;
    let mut owner = owner_with_note(&env).await;
    let mut g = Guest::new(900);
    // Updates before subscribing.
    g.type_at(&mut owner, 0, "x").await;
    assert_eq!(g.refusal(&mut owner).await, "unknown-note");
    owner
        .send(
            "sync",
            &encode_frame(&SyncFrame::Subscribe {
                note_id: "01JF0000000000000000000009".into(),
                lineage: String::new(),
                epoch: 0,
            }),
        )
        .unwrap();
    assert_eq!(g.refusal(&mut owner).await, "unknown-note");
}

// ---- resume ----

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_request_in_flight_survives_a_new_link() {
    let env = env().await;
    let mut c = owner_with_note(&env).await;
    let id = c.start_rpc("read", &json!({"id": NOTE})).unwrap();
    c.drop_link();
    c.reconnect().await.unwrap();
    let r = c.wait_response(id).await.unwrap().unwrap();
    assert_eq!(r["text"], FILE);
    // The same session goes on: the vault is still open.
    ok(&mut c, "list", json!({})).await;
}

// ---- limits ----

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn participants_per_note_are_limited() {
    let env = env_with("[limits]\nmax_participants = 1\n").await;
    let mut owner = owner_with_note(&env).await;
    let mut editor = opened(&env, member(&env, Role::Editor, "Ed")).await;
    let mut a = Guest::new(1000);
    a.join(&mut owner).await.unwrap();
    let mut b = Guest::new(1001);
    assert_eq!(b.join(&mut editor).await, Err("full".into()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn requests_over_the_message_limit_are_refused_and_the_session_goes_on() {
    let env = env_with("[limits]\nmax_message_bytes = 4096\n").await;
    let mut owner = owner_with_note(&env).await;
    let big = format!("{FILE}{}", "x".repeat(40_000));
    owner.take_events();
    owner.start_rpc("create", &json!({"text": big})).unwrap();
    // The request id is not readable from a dropped message: the error has id null.
    let v = loop {
        let msg = owner.recv("rpc").await.unwrap();
        let v: Value = serde_json::from_slice(&msg).unwrap();
        if v["t"] == "res" {
            break v;
        }
    };
    assert_eq!(v["error"]["code"], "too-large");
    assert!(v["id"].is_null());
    ok(&mut owner, "list", json!({})).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn large_requests_and_responses_travel_in_fragments() {
    let env = env().await;
    let mut owner = owner_with_note(&env).await;
    let (_, rev) = read_text(&mut owner).await;
    let long = format!("{FILE}{}", "y".repeat(100_000));
    ok(
        &mut owner,
        "write",
        json!({"id": NOTE, "text": long, "expectedRev": rev}),
    )
    .await;
    assert_eq!(read_text(&mut owner).await.0, long);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn connections_per_address_are_limited() {
    let env = env_with("[limits]\nmax_connections_per_ip = 1\n").await;
    let first = connect(&env, env.owner).await;
    let second = Client::connect(&env.url, env.owner, env.server.public_key()).await;
    assert_eq!(second.err(), Some(ClientError::Http(429)));
    first.close().await;
    // The slot is free once the server has ended the first link.
    let mut again = None;
    for _ in 0..20 {
        tokio::time::sleep(SHORT / 2).await;
        if let Ok(c) = Client::connect(&env.url, env.owner, env.server.public_key()).await {
            again = Some(c);
            break;
        }
    }
    assert!(again.is_some());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_request_header_that_never_ends_is_cut_off() {
    let env = env().await;
    let mut s = tokio::net::TcpStream::connect(env.addr).await.unwrap();
    s.write_all(b"GET /healthz HTTP/1.1\r\nHost: x\r\n")
        .await
        .unwrap();
    // The header timeout is 10 s; the server closes without an answer.
    let mut out = Vec::new();
    let read = tokio::time::timeout(Duration::from_secs(20), s.read_to_end(&mut out)).await;
    assert!(read.is_ok(), "the connection stayed open");
    assert!(!String::from_utf8_lossy(&out).contains("200"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn idle_connections_count_against_the_address_limit() {
    let env = env_with("[limits]\nmax_connections_per_ip = 2\n").await;
    let idle1 = tokio::net::TcpStream::connect(env.addr).await.unwrap();
    let idle2 = tokio::net::TcpStream::connect(env.addr).await.unwrap();
    // A third connection from the address is closed at once, before any request is read.
    let mut third = tokio::net::TcpStream::connect(env.addr).await.unwrap();
    let _ = third
        .write_all(b"GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n")
        .await;
    let mut out = Vec::new();
    let read = tokio::time::timeout(Duration::from_secs(5), third.read_to_end(&mut out)).await;
    assert!(
        matches!(read, Ok(Ok(0) | Err(_))),
        "the server answered a connection over the limit"
    );
    // Closing the idle ones frees their slots.
    drop((idle1, idle2));
    let mut health = String::new();
    for _ in 0..20 {
        tokio::time::sleep(SHORT / 2).await;
        let Ok(mut c) = tokio::net::TcpStream::connect(env.addr).await else {
            continue;
        };
        let _ = c
            .write_all(b"GET /healthz HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")
            .await;
        health.clear();
        let _ = c.read_to_string(&mut health).await;
        if health.contains("200") {
            break;
        }
    }
    assert!(health.contains("200"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_rejected_invite_code_leaves_the_right_code_open() {
    let env = env().await;
    let mut owner = opened(&env, env.owner).await;
    let code = ok(&mut owner, "invites.create", json!({"role": "editor"})).await["code"]
        .as_str()
        .unwrap()
        .to_string();
    let wrong = if code == "00000-00000" {
        "11111-11111"
    } else {
        "00000-00000"
    };
    let mut guess = Client::connect_invite(&env.url, key(), env.server.public_key())
        .await
        .unwrap();
    assert_eq!(
        err_code(&mut guess, "redeem", json!({"code": wrong, "name": "Eve"})).await,
        "invite-rejected"
    );
    let mut inv = Client::connect_invite(&env.url, key(), env.server.public_key())
        .await
        .unwrap();
    ok(&mut inv, "redeem", json!({"code": code, "name": "Ann"})).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_oversized_link_message_ends_the_link() {
    let env = env().await;
    let (mut ws, _) = tokio_tungstenite::connect_async(env.url.as_str())
        .await
        .unwrap();
    ws.send(Message::text(format!(
        "{{\"t\":\"hello\",\"v\":1,\"key\":\"{}\"}}",
        pub_hex(&env.owner)
    )))
    .await
    .unwrap();
    ws.send(Message::binary(vec![2u8; 20_000])).await.unwrap();
    let mut ended = false;
    for _ in 0..20 {
        match tokio::time::timeout(Duration::from_secs(5), ws.next()).await {
            Ok(Some(Ok(Message::Close(_)) | Err(_)) | None) => {
                ended = true;
                break;
            }
            Ok(Some(Ok(_))) => {}
            Err(_) => break,
        }
    }
    assert!(ended);
}
