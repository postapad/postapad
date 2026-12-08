//! Runs `fixtures/session/wire.json` (session frames and the secure-link envelope). The TypeScript
//! package runs the same file (`packages/protocol/test/session-wire.test.ts`).

mod support;

use postapad_protocol::session::wire::{
    ACK_MAP_BITS, CHANNEL_NAME_MAX, CRYPTO_FRAME_OVERHEAD, DATA_HEADER_MAX, LINK_FRAME_MAX,
    MESSAGE_ID_MAX, MESSAGE_MAX, SEQ_MAX, SESSION_FRAME_MAX, SESSION_ID_LEN,
};
use postapad_protocol::session::{
    Envelope, WireError, decode_session_frame, encode_session_frame, envelope_frame,
    envelope_handshake, open_envelope,
};
use serde_json::Value;
use support::{fixture, from_json, hex, hex_zeros, to_hex, to_json};

fn cases<'a>(v: &'a Value, key: &str) -> &'a Vec<Value> {
    v[key].as_array().unwrap()
}

fn zeros(c: &Value) -> usize {
    usize::try_from(c["zeros"].as_u64().unwrap_or(0)).unwrap()
}

#[test]
fn constants() {
    let v = fixture("wire.json");
    let c = &v["constants"];
    let ours: [(&str, u64); 10] = [
        ("LINK_FRAME_MAX", LINK_FRAME_MAX as u64),
        ("CRYPTO_FRAME_OVERHEAD", CRYPTO_FRAME_OVERHEAD as u64),
        ("SESSION_FRAME_MAX", SESSION_FRAME_MAX as u64),
        ("CHANNEL_NAME_MAX", CHANNEL_NAME_MAX as u64),
        ("MESSAGE_ID_MAX", MESSAGE_ID_MAX as u64),
        ("DATA_HEADER_MAX", DATA_HEADER_MAX as u64),
        ("MESSAGE_MAX", MESSAGE_MAX as u64),
        ("SESSION_ID_LEN", SESSION_ID_LEN as u64),
        ("ACK_MAP_BITS", u64::from(ACK_MAP_BITS)),
        ("SEQ_MAX", u64::from(SEQ_MAX)),
    ];
    assert_eq!(c.as_object().unwrap().len(), ours.len());
    for (name, value) in ours {
        assert_eq!(c[name].as_u64(), Some(value), "{name}");
    }
    assert_eq!(v["version"].as_u64(), Some(1));
}

#[test]
fn good_frames_round_trip() {
    let v = fixture("wire.json");
    for c in cases(&v, "good") {
        let name = c["name"].as_str().unwrap();
        let bytes = hex_zeros(c, "hex", "zeros");
        let frame = from_json(&c["frame"], zeros(c));
        assert_eq!(
            decode_session_frame(&bytes).as_ref(),
            Ok(&frame),
            "{name}: decode"
        );
        let encoded = encode_session_frame(&frame).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(to_hex(&encoded), to_hex(&bytes), "{name}: encode");
        if zeros(c) == 0 {
            assert_eq!(to_json(&frame), c["frame"], "{name}: JSON form");
        }
    }
}

#[test]
fn bad_frames_fail_to_decode() {
    let v = fixture("wire.json");
    for c in cases(&v, "bad") {
        let name = c["name"].as_str().unwrap();
        let bytes = hex_zeros(c, "hex", "zeros");
        let got = decode_session_frame(&bytes).map_err(WireError::code);
        assert_eq!(got.err(), c["error"].as_str(), "{name}");
    }
}

#[test]
fn bad_frames_fail_to_encode() {
    let v = fixture("wire.json");
    for c in cases(&v, "badEncode") {
        let name = c["name"].as_str().unwrap();
        let frame = from_json(&c["frame"], zeros(c));
        let got = encode_session_frame(&frame).map_err(WireError::code);
        assert_eq!(got.err(), c["error"].as_str(), "{name}");
    }
}

#[test]
fn envelopes() {
    let v = fixture("wire.json");
    for c in cases(&v, "envelopes") {
        let name = c["name"].as_str().unwrap();
        let bytes = hex_zeros(c, "hex", "zeros");
        let want = &c["envelope"];
        match open_envelope(&bytes) {
            None => assert!(want.is_null(), "{name}: expected an envelope"),
            Some(Envelope::Handshake { step, message }) => {
                assert_eq!(want["kind"], "handshake", "{name}");
                assert_eq!(want["step"].as_u64(), Some(u64::from(step)), "{name}");
                assert_eq!(
                    want["message"].as_str(),
                    Some(to_hex(message).as_str()),
                    "{name}"
                );
                assert_eq!(envelope_handshake(step, message), bytes, "{name}: rebuild");
            }
            Some(Envelope::Frame(frame)) => {
                assert_eq!(want["kind"], "frame", "{name}");
                assert_eq!(
                    want["frame"].as_str(),
                    Some(to_hex(frame).as_str()),
                    "{name}"
                );
                assert_eq!(envelope_frame(frame), bytes, "{name}: rebuild");
            }
        }
    }
    assert_eq!(hex("0101aabb"), envelope_handshake(1, &[0xaa, 0xbb]));
}
