//! The secure link over the real Noise implementation (`postapad-crypto`): a session (`KK`) and a
//! pairing (`XXpsk3`) handshake over a link that loses and repeats messages, then frames both
//! ways. Needs the `crypto` feature (`cargo test -p postapad-protocol --features crypto`).

use postapad_crypto::Handshake;
use postapad_crypto::keys::public_key;
use postapad_protocol::session::{
    SecureAction, SecureConfig, SecureLink, SecureState, is_initiator,
};

fn key(byte: u8) -> [u8; 32] {
    [byte; 32]
}

fn sends(actions: Vec<SecureAction>) -> (Vec<Vec<u8>>, Vec<SecureAction>) {
    let mut out = Vec::new();
    let mut other = Vec::new();
    for a in actions {
        match a {
            SecureAction::Send(b) => out.push(b),
            a => other.push(a),
        }
    }
    (out, other)
}

/// When `x` is open and `y` still waits (it wrote the last handshake message), `x` sends a frame.
fn first_frame(x: &mut SecureLink<Handshake>, y: &mut SecureLink<Handshake>) {
    if x.state() == SecureState::Open && y.state() == SecureState::Handshaking {
        x.send(b"first").unwrap();
        let (frames, _) = sends(x.drain());
        for f in frames {
            y.receive(&f);
        }
    }
}

/// Runs both sides to open, dropping every first copy of a handshake message and delivering the
/// rest twice, then checks a frame each way.
fn run(mut a: SecureLink<Handshake>, mut b: SecureLink<Handshake>) {
    let mut now = 0;
    a.start(now);
    b.start(now);
    let mut seen_a = 0usize;
    let mut seen_b = 0usize;
    while (a.state(), b.state()) != (SecureState::Open, SecureState::Open) {
        assert!(now < 14_000, "handshake did not finish");
        let (to_b, _) = sends(a.drain());
        let (to_a, _) = sends(b.drain());
        for m in to_b {
            seen_a += 1;
            if seen_a.is_multiple_of(2) {
                b.receive(&m);
                b.receive(&m);
            }
        }
        for m in to_a {
            seen_b += 1;
            if seen_b.is_multiple_of(2) {
                a.receive(&m);
                a.receive(&m);
            }
        }
        // The side that wrote the last message opens on the first frame from the peer.
        first_frame(&mut a, &mut b);
        first_frame(&mut b, &mut a);
        now += 1000;
        a.tick(now);
        b.tick(now);
    }
    a.drain();
    b.drain();
    a.send("안녕".as_bytes()).unwrap();
    let (frames, _) = sends(a.drain());
    b.receive(&frames[0]);
    b.receive(&frames[0]);
    assert_eq!(
        b.drain(),
        vec![SecureAction::Message("안녕".as_bytes().to_vec())]
    );
    assert_eq!(b.dropped(), 1, "the replayed frame is dropped");
    b.send(b"back").unwrap();
    let (frames, _) = sends(b.drain());
    a.receive(&frames[0]);
    assert_eq!(a.drain(), vec![SecureAction::Message(b"back".to_vec())]);
    assert_eq!(a.remote_static(), Some(&public_key(&key(2)).unwrap()[..]));
    assert_eq!(b.remote_static(), Some(&public_key(&key(1)).unwrap()[..]));
}

#[test]
fn session_handshake_over_a_lossy_link() {
    let (pa, pb) = (public_key(&key(1)).unwrap(), public_key(&key(2)).unwrap());
    let a_init = is_initiator(&pa, &pb);
    let a = SecureLink::new(
        Handshake::session(a_init, &key(1), &pb).unwrap(),
        SecureConfig::default(),
    );
    let b = SecureLink::new(
        Handshake::session(!a_init, &key(2), &pa).unwrap(),
        SecureConfig::default(),
    );
    run(a, b);
}

#[test]
fn pairing_handshake_over_a_lossy_link() {
    let psk = [9u8; 32];
    let a = SecureLink::new(
        Handshake::pairing(true, &key(1), &psk).unwrap(),
        SecureConfig::default(),
    );
    let b = SecureLink::new(
        Handshake::pairing(false, &key(2), &psk).unwrap(),
        SecureConfig::default(),
    );
    run(a, b);
}

#[test]
fn wrong_pairing_code_fails() {
    let mut a = SecureLink::new(
        Handshake::pairing(true, &key(1), &[9u8; 32]).unwrap(),
        SecureConfig::default(),
    );
    let mut b = SecureLink::new(
        Handshake::pairing(false, &key(2), &[8u8; 32]).unwrap(),
        SecureConfig::default(),
    );
    a.start(0);
    b.start(0);
    let mut closed = None;
    for _ in 0..4 {
        for m in sends(a.drain()).0 {
            b.receive(&m);
        }
        let (to_a, other) = sends(b.drain());
        if let Some(SecureAction::Closed { reason, .. }) = other.into_iter().next() {
            closed = Some(reason);
            break;
        }
        for m in to_a {
            a.receive(&m);
        }
    }
    assert_eq!(
        closed.as_deref(),
        Some("handshake-failed: handshake-failed")
    );
}
