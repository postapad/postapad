//! Shared helpers for the session fixture tests: hex, fixture loading and the JSON form of frames
//! (`fixtures/README.md`, session section).
#![allow(dead_code)]

use std::fmt::Write as _;
use std::fs;
use std::path::Path;

use postapad_protocol::session::{AckEntry, SessionFrame};
use serde_json::{Value, json};

pub fn fixture(name: &str) -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../fixtures/session")
        .join(name);
    serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap()
}

pub fn hex(s: &str) -> Vec<u8> {
    assert!(s.len().is_multiple_of(2), "odd hex length");
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

pub fn to_hex(b: &[u8]) -> String {
    b.iter().fold(String::new(), |mut s, x| {
        let _ = write!(s, "{x:02x}");
        s
    })
}

/// `hex` of `v[key]` followed by `v["zeros"]` (or `zeros_key`) zero bytes.
pub fn hex_zeros(v: &Value, key: &str, zeros_key: &str) -> Vec<u8> {
    let mut out = hex(v[key].as_str().unwrap_or(""));
    let zeros = v[zeros_key].as_u64().unwrap_or(0);
    out.resize(out.len() + usize::try_from(zeros).unwrap(), 0);
    out
}

fn u32_of(v: &Value) -> u32 {
    u32::try_from(v.as_u64().unwrap()).unwrap()
}

fn acks_from(v: &Value) -> Vec<AckEntry> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|a| AckEntry {
            channel: a["channel"].as_str().unwrap().to_owned(),
            next: u32_of(&a["next"]),
            have: a["have"].as_array().unwrap().iter().map(u32_of).collect(),
        })
        .collect()
}

/// JSON form → frame; `zeros` extends a data payload.
pub fn from_json(f: &Value, zeros: usize) -> SessionFrame {
    match f["t"].as_str().unwrap() {
        "hello" => SessionFrame::Hello {
            v: u8::try_from(f["v"].as_u64().unwrap()).unwrap(),
            seen: f["seen"].as_bool().unwrap(),
            sid: hex(f["sid"].as_str().unwrap()),
            acks: acks_from(&f["acks"]),
        },
        "data" => {
            let mut payload = hex(f["payload"].as_str().unwrap());
            payload.resize(payload.len() + zeros, 0);
            SessionFrame::Data {
                channel: f["channel"].as_str().unwrap().to_owned(),
                seq: u32_of(&f["seq"]),
                id: f["id"].as_str().unwrap().to_owned(),
                payload,
            }
        }
        "ack" => SessionFrame::Ack {
            acks: acks_from(&f["acks"]),
        },
        "close" => SessionFrame::Close {
            code: u8::try_from(f["code"].as_u64().unwrap()).unwrap(),
        },
        "ping" => SessionFrame::Ping,
        "pong" => SessionFrame::Pong,
        t => panic!("unknown frame type {t}"),
    }
}

fn acks_json(acks: &[AckEntry]) -> Value {
    acks.iter()
        .map(|a| json!({ "channel": a.channel, "next": a.next, "have": a.have }))
        .collect()
}

/// Frame → JSON form (payloads and session ids as hex).
pub fn to_json(f: &SessionFrame) -> Value {
    match f {
        SessionFrame::Hello { v, seen, sid, acks } => {
            json!({ "t": "hello", "v": v, "seen": seen, "sid": to_hex(sid), "acks": acks_json(acks) })
        }
        SessionFrame::Data {
            channel,
            seq,
            id,
            payload,
        } => {
            json!({ "t": "data", "channel": channel, "seq": seq, "id": id, "payload": to_hex(payload) })
        }
        SessionFrame::Ack { acks } => json!({ "t": "ack", "acks": acks_json(acks) }),
        SessionFrame::Close { code } => json!({ "t": "close", "code": code }),
        SessionFrame::Ping => json!({ "t": "ping" }),
        SessionFrame::Pong => json!({ "t": "pong" }),
    }
}
