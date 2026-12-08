//! Runs the vectors in `fixtures/crypto/` through the Rust API. The TypeScript suite in
//! `packages/crypto-wasm/test/` runs the same files through the WebAssembly build.

#[path = "support/vectors.rs"]
#[allow(dead_code)]
mod vectors;

use std::path::{Path, PathBuf};

use postapad_crypto::derive::{
    code_password, fingerprint, invite_password, pair_key, pair_room, pake_psk,
};
use postapad_crypto::keys::public_key;
use postapad_crypto::{CryptoError, Handshake, Pake};
use serde_json::Value;
use vectors::{build, channels, hex, side_from_json, unhex};

fn dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/crypto")
}

fn load(name: &str) -> Value {
    let text = std::fs::read_to_string(dir().join(name)).expect("read vector file");
    serde_json::from_str(&text).expect("vector json")
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str()
        .unwrap_or_else(|| panic!("missing string {k}"))
}

fn b(v: &Value, k: &str) -> Vec<u8> {
    unhex(s(v, k))
}

fn arr<'a>(v: &'a Value, k: &str) -> &'a Vec<Value> {
    v[k].as_array()
        .unwrap_or_else(|| panic!("missing array {k}"))
}

#[allow(clippy::needless_pass_by_value)] // Takes results straight from calls.
fn code<T>(r: Result<T, CryptoError>) -> String {
    match r {
        Ok(_) => "ok".to_owned(),
        Err(e) => e.code().to_owned(),
    }
}

#[test]
fn generated_vectors_are_current() {
    for (name, text) in vectors::generate() {
        let committed = std::fs::read_to_string(dir().join(name)).unwrap_or_default();
        assert!(
            committed == text,
            "fixtures/crypto/{name} is stale: run `cargo run -p postapad-crypto --example crypto-vectors`"
        );
    }
}

#[test]
fn error_codes_are_distinct() {
    let codes: std::collections::HashSet<_> = CryptoError::ALL.iter().map(|e| e.code()).collect();
    assert_eq!(codes.len(), CryptoError::ALL.len());
}

#[test]
fn derive_vectors() {
    let v = load("derive.json");
    for k in arr(&v, "keys") {
        assert_eq!(hex(&public_key(&b(k, "private")).unwrap()), s(k, "public"));
    }
    let private = |label: &str| {
        let k = arr(&v, "keys")
            .iter()
            .find(|k| s(k, "label") == label)
            .unwrap();
        (b(k, "private"), b(k, "public"))
    };
    for c in arr(&v, "codePasswords") {
        let p = code_password(s(c, "nameplate"), s(c, "digits")).unwrap();
        assert_eq!(hex(&p), s(c, "password"));
        assert_eq!(p, s(c, "text").as_bytes());
    }
    for c in arr(&v, "badCodePasswords") {
        assert_eq!(
            code(code_password(s(c, "nameplate"), s(c, "digits"))),
            s(c, "error")
        );
    }
    for c in arr(&v, "invitePasswords") {
        let p = invite_password(s(c, "nameplate"), &b(c, "secret")).unwrap();
        assert_eq!(hex(&p), s(c, "password"));
    }
    for c in arr(&v, "badInvitePasswords") {
        assert_eq!(
            code(invite_password(s(c, "nameplate"), &b(c, "secret"))),
            s(c, "error")
        );
    }
    for c in arr(&v, "pakePsk") {
        assert_eq!(hex(&pake_psk(&b(c, "pakeKey")).unwrap()), s(c, "psk"));
    }
    for c in arr(&v, "pairKeys") {
        let (la, pa) = private(s(c, "local"));
        let (lb, pb) = private(s(c, "remote"));
        assert_eq!(hex(&pair_key(&la, &pb).unwrap()), s(c, "pairKey"));
        assert_eq!(hex(&pair_key(&lb, &pa).unwrap()), s(c, "pairKey"));
    }
    for c in arr(&v, "badPairKeys") {
        assert_eq!(
            code(pair_key(&b(c, "localPrivate"), &b(c, "remotePublic"))),
            s(c, "error")
        );
    }
    for c in arr(&v, "rooms") {
        assert_eq!(
            pair_room(&b(c, "pairKey"), s(c, "day")).unwrap(),
            s(c, "room")
        );
    }
    for c in arr(&v, "badRooms") {
        assert_eq!(
            code(pair_room(&b(c, "pairKey"), s(c, "day"))),
            s(c, "error")
        );
    }
    for c in arr(&v, "fingerprints") {
        assert_eq!(fingerprint(&b(c, "public")).unwrap(), s(c, "fingerprint"));
    }
}

#[test]
fn spake2_vectors() {
    let v = load("spake2.json");
    for c in arr(&v, "cases") {
        let a = Pake::start_with_seed(&b(c, "password"), &b(c, "seedA")).unwrap();
        let bb = Pake::start_with_seed(&b(c, "password"), &b(c, "seedB")).unwrap();
        assert_eq!(hex(a.message()), s(c, "messageA"));
        assert_eq!(hex(bb.message()), s(c, "messageB"));
        assert_eq!(hex(&a.finish(&b(c, "messageB")).unwrap()), s(c, "key"));
        assert_eq!(hex(&bb.finish(&b(c, "messageA")).unwrap()), s(c, "key"));
    }
    for c in arr(&v, "mismatch") {
        let a = Pake::start_with_seed(&b(c, "passwordA"), &b(c, "seedA")).unwrap();
        let bb = Pake::start_with_seed(&b(c, "passwordB"), &b(c, "seedB")).unwrap();
        assert_eq!(hex(&a.finish(&b(c, "messageB")).unwrap()), s(c, "keyA"));
        assert_eq!(hex(&bb.finish(&b(c, "messageA")).unwrap()), s(c, "keyB"));
        assert_ne!(s(c, "keyA"), s(c, "keyB"));
    }
    for c in arr(&v, "badInbound") {
        let a = Pake::start_with_seed(&b(c, "password"), &b(c, "seed")).unwrap();
        assert_eq!(
            code(a.finish(&b(c, "inbound"))),
            s(c, "error"),
            "{}",
            s(c, "name")
        );
    }
    for c in arr(&v, "badStart") {
        assert_eq!(
            code(Pake::start_with_seed(&b(c, "password"), &b(c, "seed"))),
            s(c, "error")
        );
    }
    // Fresh randomness: both sides agree, and two runs differ.
    let pw = code_password("42", "123456").unwrap();
    let (x, y) = (Pake::start(&pw).unwrap(), Pake::start(&pw).unwrap());
    assert_ne!(x.message(), y.message());
    let (mx, my) = (x.message().to_vec(), y.message().to_vec());
    assert_eq!(x.finish(&my).unwrap(), y.finish(&mx).unwrap());
}

/// Replays handshake steps; returns both handshakes when every step passed without error.
fn replay(h: &Value) -> Option<(Handshake, Handshake)> {
    let mut i = build(true, &side_from_json(&h["initiator"])).unwrap();
    let mut r = build(false, &side_from_json(&h["responder"])).unwrap();
    for step in arr(h, "steps") {
        let from_initiator = s(step, "writer") == "initiator";
        let (w, rd) = if from_initiator {
            (&mut i, &mut r)
        } else {
            (&mut r, &mut i)
        };
        let written = w.write_message();
        if let Some(e) = step.get("writeError") {
            assert_eq!(code(written), e.as_str().unwrap());
            return None;
        }
        let mut m = written.unwrap();
        assert_eq!(hex(&m), s(step, "message"));
        if let Some(at) = step.get("flip") {
            m[usize::try_from(at.as_u64().unwrap()).unwrap()] ^= 1;
        }
        let read = rd.read_message(&m);
        if let Some(e) = step.get("readError") {
            assert_eq!(code(read), e.as_str().unwrap());
            // A failed handshake stays dead.
            assert_eq!(code(rd.read_message(&m)), "bad-state");
            return None;
        }
        read.unwrap();
    }
    Some((i, r))
}

#[test]
fn noise_vectors() {
    let v = load("noise.json");
    for h in arr(&v, "handshakes") {
        let (i, r) = replay(h).expect("handshake finishes");
        assert!(i.is_finished() && r.is_finished());
        assert_eq!(hex(&i.handshake_hash().unwrap()), s(h, "handshakeHash"));
        let (ci, cr) = (i.into_secure().unwrap(), r.into_secure().unwrap());
        assert_eq!(hex(&ci.remote_static()), s(h, "initiatorRemoteStatic"));
        assert_eq!(hex(&cr.remote_static()), s(h, "responderRemoteStatic"));
        assert_eq!(hex(&cr.handshake_hash()), s(h, "handshakeHash"));
        assert!(ci.is_initiator() && !cr.is_initiator());
    }
    for h in arr(&v, "failures") {
        assert!(replay(h).is_none(), "{} must fail", s(h, "name"));
    }
    for c in arr(&v, "badSetup") {
        let local = b(c, "localPrivate");
        let got = if c.get("psk").is_some() {
            code(Handshake::pairing(true, &local, &b(c, "psk")))
        } else {
            code(Handshake::session(true, &local, &b(c, "remotePublic")))
        };
        assert_eq!(got, s(c, "error"));
    }
    // An unfinished handshake cannot become a channel.
    let h = &arr(&v, "handshakes")[1];
    let i = build(true, &side_from_json(&h["initiator"])).unwrap();
    assert_eq!(code(i.into_secure()), "bad-state");
}

#[test]
fn frame_vectors() {
    let v = load("frames.json");
    for c in arr(&v, "seal") {
        let (mut i, mut r) = channels(s(c, "handshake"));
        let ch = if s(c, "from") == "initiator" {
            &mut i
        } else {
            &mut r
        };
        let counter = c["counter"].as_u64().unwrap();
        for _ in 0..counter {
            ch.seal(b"").unwrap();
        }
        assert_eq!(hex(&ch.seal(&b(c, "plaintext")).unwrap()), s(c, "frame"));
    }
    for c in arr(&v, "sealLimits") {
        let (mut i, _) = channels("session");
        let n = usize::try_from(c["plaintextZeros"].as_u64().unwrap()).unwrap();
        match c.get("error") {
            Some(e) => assert_eq!(code(i.seal(&vec![0u8; n])), e.as_str().unwrap()),
            None => assert_eq!(
                i.seal(&vec![0u8; n]).unwrap().len(),
                usize::try_from(c["frameLen"].as_u64().unwrap()).unwrap()
            ),
        }
    }
    for sc in arr(&v, "open") {
        let (i, r) = channels(s(sc, "handshake"));
        let mut ch = if s(sc, "receiver") == "initiator" {
            i
        } else {
            r
        };
        for step in arr(sc, "steps") {
            let frame = match step.get("zeros") {
                Some(n) => vec![0u8; usize::try_from(n.as_u64().unwrap()).unwrap()],
                None => b(step, "frame"),
            };
            let got = ch.open(&frame);
            match step.get("error") {
                Some(e) => assert_eq!(code(got), e.as_str().unwrap(), "{}", s(sc, "name")),
                None => assert_eq!(
                    hex(&got.unwrap()),
                    s(step, "plaintext"),
                    "{}",
                    s(sc, "name")
                ),
            }
        }
    }
}

/// The public Noise vectors (cacophony) for both patterns, run directly through snow with
/// payloads, to show the library matches other Noise implementations.
#[test]
fn cacophony_vectors() {
    let v = load("cacophony.json");
    let list = arr(&v, "vectors");
    assert_eq!(list.len(), 2);
    for t in list {
        let key = |k: &str| t.get(k).and_then(Value::as_str).map(unhex);
        let psks: Vec<[u8; 32]> = t
            .get("init_psks")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .map(|p| unhex(p.as_str().unwrap()).try_into().unwrap())
                    .collect()
            })
            .unwrap_or_default();
        let resp_psks: Vec<[u8; 32]> = t
            .get("resp_psks")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .map(|p| unhex(p.as_str().unwrap()).try_into().unwrap())
                    .collect()
            })
            .unwrap_or_default();
        let setup = |prefix: &str, psks: &[[u8; 32]]| {
            let prologue = key(&format!("{prefix}_prologue")).unwrap();
            let s_key = key(&format!("{prefix}_static")).unwrap();
            let e_key = key(&format!("{prefix}_ephemeral")).unwrap();
            let rs = key(&format!("{prefix}_remote_static"));
            let mut bld = snow::Builder::new(s(t, "protocol_name").parse().unwrap())
                .prologue(&prologue)
                .unwrap()
                .local_private_key(&s_key)
                .unwrap()
                .fixed_ephemeral_key_for_testing_only(&e_key);
            if let Some(rs) = &rs {
                bld = bld.remote_public_key(rs).unwrap();
            }
            for p in psks {
                bld = bld.psk(3, p).unwrap();
            }
            if prefix == "init" {
                bld.build_initiator()
            } else {
                bld.build_responder()
            }
            .unwrap()
        };
        let mut init = setup("init", &psks);
        let mut resp = setup("resp", &resp_psks);
        let messages = arr(t, "messages");
        let mut buf = vec![0u8; 65_535];
        let mut out = vec![0u8; 65_535];
        let mut handshake_len = 0;
        for (n, m) in messages.iter().enumerate() {
            if init.is_handshake_finished() {
                break;
            }
            handshake_len += 1;
            let (w, r) = if n % 2 == 0 {
                (&mut init, &mut resp)
            } else {
                (&mut resp, &mut init)
            };
            let len = w.write_message(&b(m, "payload"), &mut buf).unwrap();
            assert_eq!(hex(&buf[..len]), s(m, "ciphertext"));
            let plen = r.read_message(&buf[..len], &mut out).unwrap();
            assert_eq!(hex(&out[..plen]), s(m, "payload"));
        }
        assert_eq!(hex(init.get_handshake_hash()), s(t, "handshake_hash"));
        let mut ti = init.into_transport_mode().unwrap();
        let mut tr = resp.into_transport_mode().unwrap();
        for (n, m) in messages.iter().enumerate().skip(handshake_len) {
            let (w, r) = if n % 2 == 0 {
                (&mut ti, &mut tr)
            } else {
                (&mut tr, &mut ti)
            };
            let len = w.write_message(&b(m, "payload"), &mut buf).unwrap();
            assert_eq!(hex(&buf[..len]), s(m, "ciphertext"));
            r.read_message(&buf[..len], &mut out).unwrap();
        }
    }
}
