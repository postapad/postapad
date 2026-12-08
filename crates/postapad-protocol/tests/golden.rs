//! Runs the golden frames in `fixtures/protocol/`. The TypeScript package runs the same files
//! (`packages/protocol/test/golden.test.ts`).

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use postapad_protocol::consts::{MIN_PROTOCOL_V, PROTOCOL_V};
use postapad_protocol::message::{CLIENT_TAGS, ERROR_CODES, PEER_STATES, RELAY_TAGS};
use postapad_protocol::{
    ClientMessage, ForwardError, ForwardFrame, PeerId, RelayMessage, RoomId, parse_client,
    parse_relay, room_hash,
};
use serde_json::Value;

fn dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/protocol")
}

fn text(name: &str) -> String {
    let t = String::from_utf8(fs::read(dir().join(name)).unwrap()).unwrap();
    assert!(t.ends_with('\n'), "{name}: final newline");
    assert!(!t.contains('\r'), "{name}: carriage return");
    t
}

fn json(name: &str) -> Value {
    serde_json::from_str(&text(name)).unwrap()
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|s| s.as_str().unwrap().to_string())
        .collect()
}

fn tag(line: &str) -> String {
    serde_json::from_str::<Value>(line).unwrap()["t"]
        .as_str()
        .unwrap()
        .to_string()
}

fn hex(s: &str) -> Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

fn to_hex(b: &[u8]) -> String {
    use std::fmt::Write as _;
    b.iter().fold(String::new(), |mut s, x| {
        let _ = write!(s, "{x:02x}");
        s
    })
}

fn encode(side: &str, line: &str) -> Result<String, postapad_protocol::DecodeError> {
    if side == "client" {
        parse_client(line).map(|m| m.to_text())
    } else {
        parse_relay(line).map(|m| m.to_text())
    }
}

#[test]
fn every_fixture_file_is_known() {
    let mut names: Vec<String> = fs::read_dir(dir())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    assert_eq!(
        names,
        [
            "bad.json",
            "client.ndjson",
            "edge.json",
            "forward.json",
            "lenient.json",
            "relay.ndjson",
            "vocabulary.json"
        ]
    );
}

#[test]
fn vocabulary_matches_the_types() {
    let v = json("vocabulary.json");
    assert_eq!(v["protocolV"], PROTOCOL_V);
    assert_eq!(v["minProtocolV"], MIN_PROTOCOL_V);
    assert_eq!(strings(&v["clientTags"]), CLIENT_TAGS);
    assert_eq!(strings(&v["relayTags"]), RELAY_TAGS);
    let codes: Vec<&str> = ERROR_CODES.iter().map(|c| c.as_str()).collect();
    assert_eq!(strings(&v["errorCodes"]), codes);
    let fatal: Vec<&str> = ERROR_CODES
        .iter()
        .filter(|c| c.is_fatal())
        .map(|c| c.as_str())
        .collect();
    assert_eq!(strings(&v["fatalErrorCodes"]), fatal);
    let states: Vec<String> = PEER_STATES
        .iter()
        .map(|s| {
            serde_json::to_value(s)
                .unwrap()
                .as_str()
                .unwrap()
                .to_string()
        })
        .collect();
    assert_eq!(strings(&v["peerStates"]), states);
    for c in ERROR_CODES {
        assert_eq!(serde_json::to_value(c).unwrap(), c.as_str());
    }
}

#[test]
fn golden_frames_round_trip_byte_exact() {
    let v = json("vocabulary.json");
    for (file, side, tags) in [
        ("client.ndjson", "client", "clientTags"),
        ("relay.ndjson", "relay", "relayTags"),
    ] {
        let mut seen = BTreeSet::new();
        for line in text(file).lines() {
            let out = encode(side, line).unwrap_or_else(|e| panic!("{file}: {line}: {e}"));
            assert_eq!(out, line, "{file}: canonical encoding");
            seen.insert(tag(line));
        }
        let expected: BTreeSet<String> = strings(&v[tags]).into_iter().collect();
        assert_eq!(seen, expected, "{file} covers every tag");
    }
    // Every error code and peer state appears.
    let relay = text("relay.ndjson");
    for c in strings(&v["errorCodes"]) {
        assert!(
            relay.contains(&format!(r#""code":"{c}""#)),
            "error code {c} has a golden frame"
        );
    }
    for s in strings(&v["peerStates"]) {
        assert!(
            relay.contains(&format!(r#""state":"{s}""#)),
            "peer state {s} has a golden frame"
        );
    }
}

#[test]
fn request_ids_are_exposed() {
    for line in text("client.ndjson").lines() {
        let m = parse_client(line).unwrap();
        assert_eq!(m.id().is_none(), matches!(m, ClientMessage::Hello(_)));
    }
    assert!(
        text("relay.ndjson")
            .lines()
            .all(|l| parse_relay(l)
                .is_ok_and(|m| !matches!(m, RelayMessage::Welcome(w) if w.v == 0)))
    );
}

#[test]
fn lenient_inputs_encode_canonically() {
    for case in json("lenient.json").as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let out = encode(
            case["side"].as_str().unwrap(),
            case["text"].as_str().unwrap(),
        )
        .unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(out, case["canonical"].as_str().unwrap(), "{name}");
    }
}

#[test]
fn bad_frames_are_rejected_with_their_code() {
    for case in json("bad.json").as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let err = encode(
            case["side"].as_str().unwrap(),
            case["text"].as_str().unwrap(),
        )
        .err()
        .unwrap_or_else(|| panic!("{name}: accepted"));
        assert_eq!(err.code.as_str(), case["code"].as_str().unwrap(), "{name}");
    }
}

#[test]
fn edge_frames_are_accepted() {
    for case in json("edge.json").as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let line = case["text"].as_str().unwrap();
        assert_eq!(
            encode(case["side"].as_str().unwrap(), line).unwrap(),
            line,
            "{name}"
        );
    }
}

#[test]
fn forward_frames() {
    let f = json("forward.json");
    for r in f["roomHashes"].as_array().unwrap() {
        let room = RoomId::try_from(r["room"].as_str().unwrap()).unwrap();
        assert_eq!(to_hex(&room_hash(&room)), r["hash"].as_str().unwrap());
    }
    for c in f["frames"].as_array().unwrap() {
        let name = c["name"].as_str().unwrap();
        let room = RoomId::try_from(c["room"].as_str().unwrap()).unwrap();
        let payload = hex(c["payload"].as_str().unwrap());
        let peer = PeerId(u32::try_from(c["peer"].as_u64().unwrap()).unwrap());
        let frame = ForwardFrame {
            room_hash: room_hash(&room),
            peer,
            payload: &payload,
        };
        let bytes = frame.encode().unwrap();
        assert_eq!(to_hex(&bytes), c["frame"].as_str().unwrap(), "{name}");
        assert_eq!(ForwardFrame::decode(&bytes).unwrap(), frame, "{name}");
    }
    for c in f["bad"].as_array().unwrap() {
        let name = c["name"].as_str().unwrap();
        let err = ForwardFrame::decode(&hex(c["frame"].as_str().unwrap())).unwrap_err();
        let code = match err {
            ForwardError::Truncated => "truncated",
            ForwardError::UnknownType => "unknown-type",
            ForwardError::TooLarge => "too-large",
        };
        assert_eq!(code, c["error"].as_str().unwrap(), "{name}");
    }
}

#[test]
fn oversized_forward_payload() {
    let max = vec![0u8; 65_536];
    let frame = ForwardFrame {
        room_hash: [0; 16],
        peer: PeerId(1),
        payload: &max,
    };
    let bytes = frame.encode().unwrap();
    assert!(ForwardFrame::decode(&bytes).is_ok());
    let mut over = bytes.clone();
    over.push(0);
    assert_eq!(
        ForwardFrame::decode(&over).unwrap_err(),
        ForwardError::TooLarge
    );
    let big = vec![0u8; 65_537];
    assert_eq!(
        ForwardFrame {
            payload: &big,
            ..frame
        }
        .encode()
        .unwrap_err(),
        ForwardError::TooLarge
    );
}
