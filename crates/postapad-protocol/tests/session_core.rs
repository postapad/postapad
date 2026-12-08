//! Runs `fixtures/session/scenarios.json` against the sans-IO session state machine (L2 resume, L3
//! channels): replay, reorder, windows, retransmission, link switching, liveness and closing. The
//! TypeScript package runs the same file (`packages/protocol/test/session-core.test.ts`); both
//! must produce exactly the listed actions.

mod support;

use postapad_protocol::session::{
    CoreAction, CoreConfig, SendError, SessionCore, SessionFrame, decode_session_frame,
    encode_session_frame,
};
use serde_json::{Value, json};
use support::{fixture, from_json, hex, hex_zeros, to_hex, to_json};

fn config(defaults: &Value, over: &Value) -> CoreConfig {
    let get = |k: &str| {
        over.get(k)
            .or_else(|| defaults.get(k))
            .and_then(Value::as_u64)
    };
    CoreConfig {
        window: u32::try_from(get("window").unwrap()).unwrap(),
        rto_base_ms: get("rtoBaseMs").unwrap(),
        rto_max_ms: get("rtoMaxMs").unwrap(),
        ping_ms: get("pingMs").unwrap(),
        dead_ms: get("deadMs").unwrap(),
    }
}

fn action_json(a: &CoreAction) -> Value {
    match a {
        CoreAction::Tx(bytes) => {
            let frame = decode_session_frame(bytes).expect("the core sent a frame that decodes");
            json!({ "tx": to_json(&frame) })
        }
        CoreAction::Deliver {
            channel,
            id,
            payload,
        } => json!({ "deliver": { "channel": channel, "id": id, "payload": to_hex(payload) } }),
        CoreAction::Acked { channel, id } => json!({ "acked": { "channel": channel, "id": id } }),
        CoreAction::State(s) => json!({ "state": s.code() }),
        CoreAction::Closed(r) => json!({ "closed": r.code() }),
        CoreAction::LinkDead => json!({ "linkDead": true }),
    }
}

fn run_step(core: &mut SessionCore, s: &Value, label: &str) {
    let at = s["at"].as_u64().unwrap();
    let channel = s["channel"].as_str();
    match s["op"].as_str().unwrap() {
        "open" => {
            let name = channel.unwrap();
            let names: Vec<String> = match s["count"].as_u64() {
                None => vec![name.to_owned()],
                Some(n) => (0..n).map(|i| format!("{name}{i}")).collect(),
            };
            let error = names
                .iter()
                .find_map(|n| core.open(n).err())
                .map_or("ok", |e| e.code());
            assert_eq!(error, s["error"].as_str().unwrap_or("ok"), "{label}: error");
        }
        "send" => {
            let payload = hex_zeros(s, "payload", "payloadZeros");
            let got = core.send(channel.unwrap(), s["id"].as_str(), &payload, at);
            let error = match &got {
                Ok(_) => "ok",
                Err(e) => e.code(),
            };
            assert_eq!(error, s["error"].as_str().unwrap_or("ok"), "{label}: error");
            if let Some(want) = s.get("result") {
                let r = got.unwrap();
                assert_eq!(
                    json!({ "id": r.id, "status": r.status.code() }),
                    *want,
                    "{label}: result"
                );
            }
        }
        "linkUp" => core.link_up(at),
        "linkDown" => core.link_down(),
        "receive" => {
            let bytes = match s.get("frame") {
                Some(f) => encode_session_frame(&from_json(f, 0)).unwrap(),
                None => hex(s["hex"].as_str().unwrap_or("")),
            };
            core.receive(&bytes, at);
        }
        "tick" => core.tick(at),
        "close" => core.close(),
        op => panic!("{label}: unknown op {op}"),
    }
}

#[test]
fn default_config_matches() {
    let v = fixture("scenarios.json");
    assert_eq!(
        config(&v["defaultConfig"], &json!({})),
        CoreConfig::default()
    );
}

#[test]
fn scenarios() {
    let v = fixture("scenarios.json");
    let sid: [u8; 16] = hex(v["sid"].as_str().unwrap()).try_into().unwrap();
    let scenarios = v["scenarios"].as_array().unwrap();
    assert!(!scenarios.is_empty());
    for sc in scenarios {
        let name = sc["name"].as_str().unwrap();
        let cfg = config(&v["defaultConfig"], sc.get("config").unwrap_or(&json!({})));
        let mut core = SessionCore::new(sid, cfg).unwrap();
        for (i, s) in sc["steps"].as_array().unwrap().iter().enumerate() {
            let label = format!("{name} step {i} ({} at {})", s["op"], s["at"]);
            run_step(&mut core, s, &label);
            let got: Vec<Value> = core.drain().iter().map(action_json).collect();
            assert_eq!(Value::Array(got), s["expect"], "{label}");
            if let Some(want) = s.get("deadline") {
                assert_eq!(json!(core.next_deadline()), *want, "{label} deadline");
            }
        }
    }
}

// Beyond the scenarios: properties the fixtures cannot list step by step.

const SID: [u8; 16] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
const PEER: [u8; 16] = [
    16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31,
];

fn hello(seen: bool) -> Vec<u8> {
    encode_session_frame(&SessionFrame::Hello {
        v: 1,
        seen,
        sid: PEER.to_vec(),
        acks: vec![],
    })
    .unwrap()
}

fn open_core(config: CoreConfig) -> SessionCore {
    let mut core = SessionCore::new(SID, config).unwrap();
    core.open("transfer").unwrap();
    core.link_up(0);
    core.receive(&hello(true), 0);
    core.drain();
    core
}

fn data(seq: u32) -> Vec<u8> {
    encode_session_frame(&SessionFrame::Data {
        channel: "transfer".into(),
        seq,
        id: String::new(),
        payload: seq.to_be_bytes().to_vec(),
    })
    .unwrap()
}

#[test]
fn delivers_a_shuffled_stream_exactly_once_and_in_order() {
    // Deterministic scramble with repeats: every seq arrives 1-3 times, at most 40 places early.
    let mut core = open_core(CoreConfig::default());
    let n: u32 = 200;
    let mut order: Vec<(u64, u32)> = Vec::new();
    let mut x: u64 = 0x9e37_79b9_7f4a_7c15;
    for seq in 0..n {
        for _ in 0..=(x % 3) {
            x = x.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
            order.push((u64::from(seq) * 16 + (x >> 33) % 600, seq));
        }
    }
    order.sort_unstable();
    let mut delivered = Vec::new();
    let mut rounds = 0;
    while delivered.len() < n as usize {
        rounds += 1;
        assert!(rounds < 50, "stalled at {}", delivered.len());
        for &(_, seq) in &order {
            core.receive(&data(seq), 1);
            for a in core.drain() {
                if let CoreAction::Deliver { id, .. } = a {
                    delivered.push(id);
                }
            }
        }
    }
    let want: Vec<String> = (0..n).map(|s| format!("#{s}")).collect();
    assert_eq!(delivered, want);
}

#[test]
fn deadlines_follow_the_clock() {
    let mut core = open_core(CoreConfig::default());
    assert_eq!(core.next_deadline(), Some(10_000));
    core.send("transfer", None, b"x", 5).unwrap();
    core.drain();
    assert_eq!(core.next_deadline(), Some(1005));
    core.tick(1005);
    assert_eq!(core.drain().len(), 1);
    assert_eq!(core.next_deadline(), Some(3005));
    core.link_down();
    assert_eq!(core.next_deadline(), None);
    core.close();
    assert_eq!(core.next_deadline(), None);
    assert_eq!(
        core.send("transfer", None, b"", 0)
            .err()
            .map(SendError::code),
        Some("closed")
    );
}
