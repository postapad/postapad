//! Generates the language-neutral vectors in `fixtures/crypto/` (except `cacophony.json`, copied
//! from the public Noise test vectors). Used by `examples/crypto-vectors.rs` to write the files and
//! by `tests/vectors.rs` to check that the committed files are current. Every key and ephemeral
//! key is `SHA-256("postapad test key " ‖ label)`, so the files can be rebuilt from this code.

use postapad_crypto::derive::{
    code_password, fingerprint, invite_password, pair_key, pair_room, pake_psk,
};
use postapad_crypto::frame::{MAX_FRAME_LEN, MAX_PLAINTEXT_LEN};
use postapad_crypto::keys::public_key;
use postapad_crypto::noise::{
    PAIR_PATTERN, PAIR_PROLOGUE, SESSION_PATTERN, SESSION_PROLOGUE, SESSION_VERSION,
};
use postapad_crypto::pake::PAKE_IDENTITY;
use postapad_crypto::{CryptoError, Handshake, Pake, SecureChannel};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// Low-order X25519 points (u = 0, u = 1, and a point of order 8).
pub const LOW_ORDER: [&str; 3] = [
    "0000000000000000000000000000000000000000000000000000000000000000",
    "0100000000000000000000000000000000000000000000000000000000000000",
    "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
];

pub fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    bytes.iter().fold(String::new(), |mut s, b| {
        let _ = write!(s, "{b:02x}");
        s
    })
}

pub fn unhex(s: &str) -> Vec<u8> {
    assert!(s.len().is_multiple_of(2), "odd hex length");
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).expect("hex"))
        .collect()
}

pub fn test_key(label: &str) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"postapad test key ");
    h.update(label.as_bytes());
    h.finalize().into()
}

fn err(e: CryptoError) -> Value {
    json!(e.code())
}

fn pretty(v: &Value) -> String {
    let mut s = serde_json::to_string_pretty(v).expect("json");
    s.push('\n');
    s
}

/// `(file name, contents)` of every generated vector file.
#[must_use]
pub fn generate() -> Vec<(&'static str, String)> {
    vec![
        ("derive.json", pretty(&derive())),
        ("spake2.json", pretty(&spake2())),
        ("noise.json", pretty(&noise())),
        ("frames.json", pretty(&frames())),
    ]
}

fn party(label: &str) -> Value {
    let private = test_key(label);
    json!({ "label": label, "private": hex(&private), "public": hex(&public_key(&private).unwrap()) })
}

fn derive() -> Value {
    let names = ["alice", "bob", "carol"];
    let keys: Vec<Value> = names.iter().map(|n| party(n)).collect();

    let codes: Vec<Value> = [("42", "123456"), ("1", "000000"), ("9999", "999999")]
        .iter()
        .map(|(n, d)| {
            let p = code_password(n, d).unwrap();
            json!({ "nameplate": n, "digits": d, "password": hex(&p), "text": String::from_utf8(p).unwrap() })
        })
        .collect();
    let bad_codes: Vec<Value> = [
        ("0", "123456"),
        ("042", "123456"),
        ("10000", "123456"),
        ("", "123456"),
        ("4a", "123456"),
        ("42", "12345"),
        ("42", "1234567"),
        ("42", "12a456"),
        ("42", "12 456"),
    ]
    .iter()
    .map(|(n, d)| json!({ "nameplate": n, "digits": d, "error": err(code_password(n, d).unwrap_err()) }))
    .collect();

    let secrets: [Vec<u8>; 2] = [(0u8..16).collect(), test_key("invite")[..16].to_vec()];
    let invites: Vec<Value> = [("42", &secrets[0]), ("7", &secrets[1])]
        .iter()
        .map(|(n, s)| {
            let p = invite_password(n, s).unwrap();
            json!({ "nameplate": n, "secret": hex(s), "password": hex(&p), "text": String::from_utf8(p).unwrap() })
        })
        .collect();
    let bad_invites: Vec<Value> = [("42", &secrets[0][..15]), ("042", &secrets[0][..]), ("42", &[0u8; 17][..])]
        .iter()
        .map(|(n, s)| json!({ "nameplate": n, "secret": hex(s), "error": err(invite_password(n, s).unwrap_err()) }))
        .collect();

    let pake_key = test_key("pake key");
    let psks =
        vec![json!({ "pakeKey": hex(&pake_key), "psk": hex(&pake_psk(&pake_key).unwrap()) })];

    let mut pair_keys = Vec::new();
    for (a, b) in [("alice", "bob"), ("alice", "carol"), ("carol", "bob")] {
        let (pa, pb) = (test_key(a), test_key(b));
        let ab = pair_key(&pa, &public_key(&pb).unwrap()).unwrap();
        let ba = pair_key(&pb, &public_key(&pa).unwrap()).unwrap();
        assert_eq!(ab, ba, "pair key must be symmetric");
        pair_keys.push(json!({ "local": a, "remote": b, "pairKey": hex(&ab) }));
    }
    let alice = test_key("alice");
    let mut bad_pair_keys: Vec<Value> = LOW_ORDER
        .iter()
        .map(|p| {
            let e = pair_key(&alice, &unhex(p)).unwrap_err();
            assert_eq!(e, CryptoError::WeakKey);
            json!({ "localPrivate": hex(&alice), "remotePublic": p, "error": err(e) })
        })
        .collect();
    let own = public_key(&alice).unwrap();
    bad_pair_keys.push(json!({ "localPrivate": hex(&alice), "remotePublic": hex(&own), "error": err(pair_key(&alice, &own).unwrap_err()) }));
    bad_pair_keys.push(json!({ "localPrivate": hex(&alice), "remotePublic": hex(&own[..31]), "error": err(pair_key(&alice, &own[..31]).unwrap_err()) }));

    let ab_key = pair_key(&alice, &public_key(&test_key("bob")).unwrap()).unwrap();
    let rooms: Vec<Value> = ["2026-12-08", "2026-12-09", "2000-01-01"]
        .iter()
        .map(|d| json!({ "pairKey": hex(&ab_key), "day": d, "room": pair_room(&ab_key, d).unwrap() }))
        .collect();
    let bad_days: Vec<Value> = ["2026-12-8", "2026-13-01", "2026-12-00", "2026/12/08", "2026-12-32", " 2026-12-08", "2026-12-08Z"]
        .iter()
        .map(|d| json!({ "pairKey": hex(&ab_key), "day": d, "error": err(pair_room(&ab_key, d).unwrap_err()) }))
        .collect();

    let mut fp_keys: Vec<Vec<u8>> = names
        .iter()
        .map(|n| public_key(&test_key(n)).unwrap().to_vec())
        .collect();
    fp_keys.push(vec![0u8; 32]);
    fp_keys.push(vec![0xff; 32]);
    let fingerprints: Vec<Value> = fp_keys
        .iter()
        .map(|k| json!({ "public": hex(k), "fingerprint": fingerprint(k).unwrap() }))
        .collect();

    json!({
        "keys": keys,
        "codePasswords": codes,
        "badCodePasswords": bad_codes,
        "invitePasswords": invites,
        "badInvitePasswords": bad_invites,
        "pakePsk": psks,
        "pairKeys": pair_keys,
        "badPairKeys": bad_pair_keys,
        "rooms": rooms,
        "badRooms": bad_days,
        "fingerprints": fingerprints,
    })
}

fn spake2() -> Value {
    let pw = code_password("42", "123456").unwrap();
    let invite = invite_password("42", &(0u8..16).collect::<Vec<u8>>()).unwrap();
    let (seed_a, seed_b) = (test_key("spake a"), test_key("spake b"));

    let run = |pa: &[u8], pb: &[u8]| {
        let a = Pake::start_with_seed(pa, &seed_a).unwrap();
        let b = Pake::start_with_seed(pb, &seed_b).unwrap();
        let (ma, mb) = (a.message().to_vec(), b.message().to_vec());
        let ka = a.finish(&mb).unwrap();
        let kb = b.finish(&ma).unwrap();
        (ma, mb, ka, kb)
    };

    let mut cases = Vec::new();
    for (name, p) in [("code", &pw), ("invite", &invite)] {
        let (ma, mb, ka, kb) = run(p, p);
        assert_eq!(ka, kb);
        cases.push(json!({
            "name": name, "password": hex(p), "seedA": hex(&seed_a), "seedB": hex(&seed_b),
            "messageA": hex(&ma), "messageB": hex(&mb), "key": hex(&ka),
        }));
    }

    let wrong = code_password("42", "123457").unwrap();
    let (ma, mb, ka, kb) = run(&pw, &wrong);
    assert_ne!(ka, kb);
    let mismatch = vec![json!({
        "name": "wrong-digit", "passwordA": hex(&pw), "passwordB": hex(&wrong),
        "seedA": hex(&seed_a), "seedB": hex(&seed_b),
        "messageA": hex(&ma), "messageB": hex(&mb), "keyA": hex(&ka), "keyB": hex(&kb),
    })];

    // Malformed inbound messages for side A (password `pw`, seed A).
    let (own, good) = {
        let (ma, mb, _, _) = run(&pw, &pw);
        (ma, mb)
    };
    let fail = |inbound: &[u8]| Pake::start_with_seed(&pw, &seed_a).unwrap().finish(inbound);
    let mut not_point = None;
    for i in 0u8..=255 {
        let mut m = vec![b'S'; 1];
        m.extend_from_slice(&[i; 32]);
        if fail(&m).is_err() {
            not_point = Some(m);
            break;
        }
    }
    let not_point = not_point.expect("some y is not on the curve");
    let mut side_a = good.clone();
    side_a[0] = b'A';
    let bad_inputs: Vec<(&str, Vec<u8>)> = vec![
        ("short", good[..32].to_vec()),
        ("long", [good.as_slice(), &[0]].concat()),
        ("wrong-side", side_a),
        ("reflected", own),
        ("not-a-point", not_point),
    ];
    let bad: Vec<Value> = bad_inputs
        .iter()
        .map(|(name, m)| json!({ "name": name, "password": hex(&pw), "seed": hex(&seed_a), "inbound": hex(m), "error": err(fail(m).unwrap_err()) }))
        .collect();
    let bad_start = vec![
        json!({ "name": "empty-password", "password": "", "seed": hex(&seed_a), "error": err(Pake::start_with_seed(b"", &seed_a).err().unwrap()) }),
        json!({ "name": "short-seed", "password": hex(&pw), "seed": hex(&seed_a[..31]), "error": err(Pake::start_with_seed(&pw, &seed_a[..31]).err().unwrap()) }),
    ];

    json!({
        "identity": String::from_utf8(PAKE_IDENTITY.to_vec()).unwrap(),
        "cases": cases,
        "mismatch": mismatch,
        "badInbound": bad,
        "badStart": bad_start,
    })
}

/// Settings of one side of a handshake vector.
pub struct Side {
    pub private: Vec<u8>,
    pub ephemeral: Vec<u8>,
    pub psk: Option<Vec<u8>>,
    pub remote_public: Option<Vec<u8>>,
}

pub fn side_from_json(v: &Value) -> Side {
    let field = |k: &str| v.get(k).and_then(Value::as_str).map(unhex);
    Side {
        private: field("private").unwrap(),
        ephemeral: field("ephemeral").unwrap(),
        psk: field("psk"),
        remote_public: field("remotePublic"),
    }
}

pub fn build(initiator: bool, s: &Side) -> Result<Handshake, CryptoError> {
    match (&s.psk, &s.remote_public) {
        (Some(psk), None) => {
            Handshake::pairing_with_ephemeral(initiator, &s.private, psk, &s.ephemeral)
        }
        (None, Some(remote)) => {
            Handshake::session_with_ephemeral(initiator, &s.private, remote, &s.ephemeral)
        }
        _ => panic!("a side has either psk or remotePublic"),
    }
}

fn side_json(label: &str, eph: &str, psk: Option<&[u8]>, remote: Option<&str>) -> Value {
    let mut v = json!({
        "label": label,
        "private": hex(&test_key(label)),
        "ephemeral": hex(&test_key(eph)),
    });
    if let Some(psk) = psk {
        v["psk"] = json!(hex(psk));
    }
    if let Some(r) = remote {
        v["remotePublic"] = json!(hex(&public_key(&test_key(r)).unwrap()));
    }
    v
}

/// Runs a handshake vector: `flip` maps a step index to a byte index that is flipped before the
/// reader reads it. Returns the steps and, when it finished, both channels.
fn run_handshake(
    init: &Value,
    resp: &Value,
    flip: Option<(usize, usize)>,
    first_writer_is_responder: bool,
) -> (Vec<Value>, Option<(SecureChannel, SecureChannel)>) {
    let mut i = build(true, &side_from_json(init)).unwrap();
    let mut r = build(false, &side_from_json(resp)).unwrap();
    let mut steps = Vec::new();
    if first_writer_is_responder {
        let e = r.write_message().unwrap_err();
        steps.push(json!({ "writer": "responder", "writeError": err(e) }));
        return (steps, None);
    }
    let mut initiator_writes = true;
    let mut n = 0;
    while !(i.is_finished() && r.is_finished()) {
        let (w, rd) = if initiator_writes {
            (&mut i, &mut r)
        } else {
            (&mut r, &mut i)
        };
        let mut m = w.write_message().unwrap();
        let mut step = json!({ "writer": if initiator_writes { "initiator" } else { "responder" }, "message": hex(&m) });
        if let Some((at, byte)) = flip
            && at == n
        {
            m[byte] ^= 1;
            step["flip"] = json!(byte);
        }
        if let Err(e) = rd.read_message(&m) {
            step["readError"] = err(e);
            steps.push(step);
            return (steps, None);
        }
        steps.push(step);
        initiator_writes = !initiator_writes;
        n += 1;
    }
    assert_eq!(i.handshake_hash(), r.handshake_hash());
    (
        steps,
        Some((i.into_secure().unwrap(), r.into_secure().unwrap())),
    )
}

fn pair_psk(digits: &str) -> Vec<u8> {
    // The PAKE key of the matching run in spake2.json, as a real pairing would use it.
    let pw = code_password("42", digits).unwrap();
    let a = Pake::start_with_seed(&pw, &test_key("spake a")).unwrap();
    let b = Pake::start_with_seed(&pw, &test_key("spake b")).unwrap();
    let key = a.finish(b.message()).unwrap();
    pake_psk(&key).unwrap().to_vec()
}

/// The two handshakes that `frames.json` builds on: (name, initiator, responder).
pub fn base_handshakes() -> Vec<(&'static str, Value, Value)> {
    let psk = pair_psk("123456");
    vec![
        (
            "pair",
            side_json("alice", "alice ephemeral pair", Some(&psk), None),
            side_json("bob", "bob ephemeral pair", Some(&psk), None),
        ),
        (
            "session",
            side_json("alice", "alice ephemeral session", None, Some("bob")),
            side_json("bob", "bob ephemeral session", None, Some("alice")),
        ),
    ]
}

/// Finished channels of a base handshake: (initiator, responder).
pub fn channels(name: &str) -> (SecureChannel, SecureChannel) {
    let (_, init, resp) = base_handshakes()
        .into_iter()
        .find(|(n, _, _)| *n == name)
        .unwrap();
    run_handshake(&init, &resp, None, false).1.unwrap()
}

/// (name, initiator, responder, flipped byte, responder writes first).
type FailureCase = (&'static str, Value, Value, Option<(usize, usize)>, bool);

fn noise() -> Value {
    let mut handshakes = Vec::new();
    for (name, init, resp) in base_handshakes() {
        let pattern = if name == "pair" {
            PAIR_PATTERN
        } else {
            SESSION_PATTERN
        };
        let (steps, chans) = run_handshake(&init, &resp, None, false);
        let (ci, cr) = chans.unwrap();
        handshakes.push(json!({
            "name": name, "pattern": pattern, "initiator": init, "responder": resp, "steps": steps,
            "handshakeHash": hex(&ci.handshake_hash()),
            "initiatorRemoteStatic": hex(&ci.remote_static()),
            "responderRemoteStatic": hex(&cr.remote_static()),
        }));
    }

    let wrong_psk = pair_psk("123457");
    let good_psk = pair_psk("123456");
    let failures: Vec<FailureCase> = vec![
        (
            "pair-wrong-code",
            side_json("alice", "alice ephemeral pair", Some(&good_psk), None),
            side_json("bob", "bob ephemeral pair", Some(&wrong_psk), None),
            None,
            false,
        ),
        (
            "pair-tampered-second-message",
            side_json("alice", "alice ephemeral pair", Some(&good_psk), None),
            side_json("bob", "bob ephemeral pair", Some(&good_psk), None),
            Some((1, 40)),
            false,
        ),
        (
            "session-initiator-expects-other-device",
            side_json("alice", "alice ephemeral session", None, Some("carol")),
            side_json("bob", "bob ephemeral session", None, Some("alice")),
            None,
            false,
        ),
        (
            "session-responder-expects-other-device",
            side_json("alice", "alice ephemeral session", None, Some("bob")),
            side_json("bob", "bob ephemeral session", None, Some("carol")),
            None,
            false,
        ),
        (
            "session-tampered-first-message",
            side_json("alice", "alice ephemeral session", None, Some("bob")),
            side_json("bob", "bob ephemeral session", None, Some("alice")),
            Some((0, 5)),
            false,
        ),
        (
            "session-responder-writes-first",
            side_json("alice", "alice ephemeral session", None, Some("bob")),
            side_json("bob", "bob ephemeral session", None, Some("alice")),
            None,
            true,
        ),
    ];
    let failures: Vec<Value> = failures
        .into_iter()
        .map(|(name, init, resp, flip, resp_first)| {
            let pattern = if init.get("psk").is_some() { PAIR_PATTERN } else { SESSION_PATTERN };
            let (steps, chans) = run_handshake(&init, &resp, flip, resp_first);
            assert!(chans.is_none(), "{name} must fail");
            json!({ "name": name, "pattern": pattern, "initiator": init, "responder": resp, "steps": steps })
        })
        .collect();

    let bob = test_key("bob");
    let weak: Vec<Value> = LOW_ORDER
        .iter()
        .map(|p| {
            let e = Handshake::session(true, &bob, &unhex(p)).err().unwrap();
            json!({ "pattern": SESSION_PATTERN, "localPrivate": hex(&bob), "remotePublic": p, "error": err(e) })
        })
        .collect();
    let bad_keys = vec![
        json!({ "pattern": PAIR_PATTERN, "localPrivate": hex(&bob[..31]), "psk": hex(&good_psk), "error": err(Handshake::pairing(true, &bob[..31], &good_psk).err().unwrap()) }),
        json!({ "pattern": PAIR_PATTERN, "localPrivate": hex(&bob), "psk": hex(&good_psk[..16]), "error": err(Handshake::pairing(true, &bob, &good_psk[..16]).err().unwrap()) }),
    ];

    let bad_setup: Vec<Value> = [weak, bad_keys].concat();
    json!({
        "sessionVersion": SESSION_VERSION,
        "pairPrologue": String::from_utf8(PAIR_PROLOGUE.to_vec()).unwrap(),
        "sessionPrologue": String::from_utf8(SESSION_PROLOGUE.to_vec()).unwrap(),
        "handshakes": handshakes,
        "failures": failures,
        "badSetup": bad_setup,
    })
}

fn frame_plaintext(counter: u64) -> Vec<u8> {
    match counter {
        0 => b"hello".to_vec(),
        1 => Vec::new(),
        2 => "안녕하세요".as_bytes().to_vec(),
        c => format!("frame {c}").into_bytes(),
    }
}

fn frames() -> Value {
    let (mut si, mut sr) = channels("session");
    let (mut pi, _) = channels("pair");

    // Initiator frames 0..=1100 on the session channel.
    let all: Vec<Vec<u8>> = (0..=1100)
        .map(|c| si.seal(&frame_plaintext(c)).unwrap())
        .collect();
    let resp0 = sr.seal(b"from responder").unwrap();
    let pair0 = pi.seal(b"hello").unwrap();

    let seal: Vec<Value> = (0..3)
        .map(|c| json!({ "handshake": "session", "from": "initiator", "counter": c, "plaintext": hex(&frame_plaintext(c)), "frame": hex(&all[c as usize]) }))
        .chain([
            json!({ "handshake": "session", "from": "responder", "counter": 0, "plaintext": hex(b"from responder"), "frame": hex(&resp0) }),
            json!({ "handshake": "pair", "from": "initiator", "counter": 0, "plaintext": hex(b"hello"), "frame": hex(&pair0) }),
        ])
        .collect();

    let (mut ci, _) = channels("session");
    let max_ok = ci.seal(&vec![0u8; MAX_PLAINTEXT_LEN]).unwrap();
    assert_eq!(max_ok.len(), MAX_FRAME_LEN);
    let seal_limits = vec![
        json!({ "plaintextZeros": MAX_PLAINTEXT_LEN, "frameLen": MAX_FRAME_LEN }),
        json!({ "plaintextZeros": MAX_PLAINTEXT_LEN + 1, "error": err(ci.seal(&vec![0u8; MAX_PLAINTEXT_LEN + 1]).unwrap_err()) }),
    ];

    let f = |c: usize| hex(&all[c]);
    let ok = |c: usize| json!({ "frame": f(c), "plaintext": hex(&frame_plaintext(c as u64)) });
    let mut counter_changed = all[0].clone();
    counter_changed[7] = 1;
    let mut flipped = all[0].clone();
    flipped[10] ^= 0x80;
    let mut reserved = vec![0xff; 8];
    reserved.extend_from_slice(&[0u8; 16]);

    let scenarios: Vec<(&str, &str, Vec<Value>)> = vec![
        ("in-order", "responder", vec![ok(0), ok(1), ok(2)]),
        ("reordered", "responder", vec![ok(2), ok(0), ok(1)]),
        (
            "duplicate",
            "responder",
            vec![ok(0), ok(1), json!({ "frame": f(0), "error": "replay" })],
        ),
        (
            "window",
            "responder",
            vec![
                ok(1100),
                json!({ "frame": f(76), "error": "stale" }),
                ok(77),
                json!({ "frame": f(77), "error": "replay" }),
                ok(1099),
                json!({ "frame": f(1100), "error": "replay" }),
            ],
        ),
        (
            "damaged",
            "responder",
            vec![
                json!({ "frame": hex(&all[0][..23]), "error": "bad-frame" }),
                json!({ "frame": hex(&all[0][..all[0].len() - 1]), "error": "decrypt" }),
                json!({ "frame": hex(&flipped), "error": "decrypt" }),
                json!({ "frame": hex(&counter_changed), "error": "decrypt" }),
                json!({ "frame": hex(&reserved), "error": "bad-frame" }),
                json!({ "zeros": MAX_FRAME_LEN + 1, "error": "too-large" }),
                ok(0),
            ],
        ),
        (
            "wrong-key",
            "responder",
            vec![json!({ "frame": hex(&pair0), "error": "decrypt" }), ok(0)],
        ),
        (
            "wrong-direction",
            "initiator",
            vec![
                json!({ "frame": f(0), "error": "decrypt" }),
                json!({ "frame": hex(&resp0), "plaintext": hex(b"from responder") }),
            ],
        ),
    ];

    // Check every scenario here as the tests will.
    let open: Vec<Value> = scenarios
        .into_iter()
        .map(|(name, receiver, steps)| {
            let (i, r) = channels("session");
            let mut ch = if receiver == "initiator" { i } else { r };
            for s in &steps {
                let frame = match s.get("zeros") {
                    Some(n) => vec![0u8; usize::try_from(n.as_u64().unwrap()).unwrap()],
                    None => unhex(s["frame"].as_str().unwrap()),
                };
                match ch.open(&frame) {
                    Ok(p) => assert_eq!(hex(&p), s["plaintext"].as_str().unwrap(), "{name}"),
                    Err(e) => assert_eq!(e.code(), s["error"].as_str().unwrap(), "{name}"),
                }
            }
            json!({ "name": name, "handshake": "session", "receiver": receiver, "steps": steps })
        })
        .collect();

    json!({
        "frameLayout": "counter (8 bytes, big-endian) || ChaCha20-Poly1305 ciphertext || tag (16 bytes)",
        "replayWindow": 1024,
        "seal": seal,
        "sealLimits": seal_limits,
        "open": open,
    })
}
