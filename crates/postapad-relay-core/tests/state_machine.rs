//! Targeted state-machine tests: one rule per test.

mod common;

use common::{Net, error_code, joined, peer_events, signal_ids};
use postapad_protocol::message::{ErrorCode, PeerState, RelayMessage};
use postapad_protocol::{ForwardFrame, PeerId, parse_relay, room_hash};
use postapad_relay_core::{
    CloseReason, Config, ForwardConfig, Output, Relay, SeededEntropy, TokenAuth, hash_token,
};

fn net() -> Net {
    Net::new(Config::default(), 7)
}

/// Like `net()` but connections stay open through long waits, so tests of hold and queue timing are
/// not disturbed by the idle limit.
fn net_long() -> Net {
    Net::new(
        Config {
            idle_ms: 600_000,
            ..Config::default()
        },
        7,
    )
}

/// Two clients joined to a fresh nameplate room.
fn pair(
    n: &mut Net,
) -> (
    postapad_relay_core::ConnId,
    postapad_relay_core::ConnId,
    postapad_protocol::RoomId,
    (PeerId, String),
    (PeerId, String),
) {
    let (a, _) = n.connect_hello();
    let (b, _) = n.connect_hello();
    let room = n.allocate(a);
    let (pa, _, ta) = joined(&n.join(a, &room, None));
    let (pb, peers, tb) = joined(&n.join(b, &room, None));
    assert_eq!(peers, vec![pa]);
    n.take(a);
    (a, b, room, (pa, ta), (pb, tb))
}

#[test]
fn hello_gives_a_welcome_with_the_configured_limits() {
    let mut n = net();
    let c = n.connect();
    n.send(c, r#"{"t":"hello","v":1,"client":"postapad-web/0.118.0"}"#);
    let m = n.take(c);
    let [RelayMessage::Welcome(w)] = m.as_slice() else {
        panic!("{m:?}")
    };
    assert_eq!(w.v, 1);
    assert_eq!(w.limits.signal_body, 16384);
    assert_eq!(w.limits.forward_payload, 0);
    assert!(!w.forward);
    assert_eq!(
        (
            w.limits.room_capacity,
            w.limits.msg_rate,
            w.limits.msg_burst
        ),
        (2, 20, 60)
    );
    assert_eq!((w.limits.idle_sec, w.limits.resume_sec), (60, 60));
    // Every frame the relay writes parses back to itself.
    let text = m[0].to_text();
    assert_eq!(parse_relay(&text).unwrap().to_text(), text);
}

#[test]
fn a_newer_client_is_answered_with_the_relay_version() {
    let mut n = net();
    let c = n.connect();
    n.send(
        c,
        r#"{"t":"hello","v":2,"client":"postapad-cli/0.1.0 (test)"}"#,
    );
    let RelayMessage::Welcome(w) = &n.take(c)[0] else {
        panic!()
    };
    assert_eq!(w.v, 1);
}

#[test]
fn an_old_client_gets_bad_version_and_is_closed() {
    let cfg = Config {
        min_client_v: 2,
        ..Config::default()
    };
    let mut n = Net::new(cfg, 1);
    let c = n.connect();
    n.send(c, r#"{"t":"hello","v":1,"client":"x/1"}"#);
    assert_eq!(error_code(&n.take(c)), Some(ErrorCode::BadVersion));
    assert_eq!(n.closed.get(&c), Some(&CloseReason::Fatal));
    assert_eq!(CloseReason::Fatal.ws_code(), 1008);
}

#[test]
fn token_auth_requires_and_checks_the_token() {
    let auth = TokenAuth::new(vec![hash_token("relay-token-EXAMPLE-0001")]);
    let mut n = Net::with_auth(Config::default(), Box::new(auth), 1);
    let none = n.connect();
    n.send(none, r#"{"t":"hello","v":1,"client":"x/1"}"#);
    assert_eq!(error_code(&n.take(none)), Some(ErrorCode::AuthRequired));
    let bad = n.connect();
    n.send(
        bad,
        r#"{"t":"hello","v":1,"client":"x/1","auth":{"token":"nope"}}"#,
    );
    assert_eq!(error_code(&n.take(bad)), Some(ErrorCode::AuthFailed));
    assert!(n.closed.contains_key(&bad));
    let good = n.connect();
    n.send(
        good,
        r#"{"t":"hello","v":1,"client":"x/1","auth":{"token":"relay-token-EXAMPLE-0001"}}"#,
    );
    assert!(matches!(
        n.take(good).as_slice(),
        [RelayMessage::Welcome(_)]
    ));
    // The token never shows up in anything the relay printed.
    assert!(!n.transcript.iter().any(|l| l.contains("EXAMPLE")));
}

#[test]
fn anything_before_hello_is_fatal_and_silence_times_out() {
    let mut n = net();
    let c = n.connect();
    n.send(c, r#"{"t":"ping","id":"01JEX4Q8M2Z7T3V5W9Y0A1B2C3"}"#);
    assert_eq!(error_code(&n.take(c)), Some(ErrorCode::BadMessage));
    assert!(n.closed.contains_key(&c));
    let silent = n.connect();
    n.advance(4_999);
    assert!(!n.closed.contains_key(&silent));
    n.advance(1);
    assert_eq!(n.closed.get(&silent), Some(&CloseReason::HelloTimeout));
}

#[test]
fn a_second_hello_and_garbage_are_non_fatal_after_hello() {
    let mut n = net();
    let (c, _) = n.connect_hello();
    n.send(c, r#"{"t":"hello","v":1,"client":"x/1"}"#);
    assert_eq!(error_code(&n.take(c)), Some(ErrorCode::BadMessage));
    n.send(c, "not json");
    assert_eq!(error_code(&n.take(c)), Some(ErrorCode::BadMessage));
    assert!(!n.closed.contains_key(&c));
    let big = format!(r#"{{"t":"ping","id":"{}"}}"#, " ".repeat(40_000));
    n.send(c, &big);
    assert_eq!(error_code(&n.take(c)), Some(ErrorCode::TooLarge));
    assert_eq!(n.closed.get(&c), Some(&CloseReason::TooLarge));
}

#[test]
fn ping_is_answered_and_repeated_ids_get_the_same_reply() {
    let mut n = net();
    let (c, _) = n.connect_hello();
    let id = n.id();
    let text = format!(r#"{{"t":"ping","id":"{id}"}}"#);
    n.send(c, &text);
    n.send(c, &text);
    let m = n.take(c);
    assert_eq!(m.len(), 2);
    assert_eq!(m[0], m[1]);
}

#[test]
fn two_devices_pair_through_a_nameplate_and_exchange_signals() {
    let mut n = net();
    let (a, b, room, (pa, _), (pb, _)) = pair(&mut n);
    // A saw B join (taken in pair(); join again to check the event on a third run is not needed).
    let id = n.signal(a, &room, None, 1);
    let got = n.take(b);
    assert_eq!(signal_ids(&got), vec![id.clone()]);
    let RelayMessage::Signal(s) = &got[0] else {
        panic!()
    };
    assert_eq!((s.from, &s.room), (pa, &room));
    assert!(matches!(n.take(a).as_slice(), [RelayMessage::Ack(k)] if k.re == id));
    let id2 = n.signal(b, &room, Some(pa), 2);
    assert_eq!(signal_ids(&n.take(a)), vec![id2]);
    assert_ne!(pa, pb);
}

#[test]
fn a_join_is_announced_to_the_other_peer() {
    let mut n = net();
    let (a, _) = n.connect_hello();
    let (b, _) = n.connect_hello();
    let room = n.allocate(a);
    let (pa, _, _) = joined(&n.join(a, &room, None));
    let (pb, _, _) = joined(&n.join(b, &room, None));
    assert_eq!(peer_events(&n.take(a)), vec![(pb, PeerState::Joined)]);
    assert!(peer_events(&n.take(b)).is_empty());
    assert_ne!(pa, pb);
}

#[test]
fn signal_errors() {
    let mut n = net();
    let (a, b, room, (pa, _), _) = pair(&mut n);
    let (c, _) = n.connect_hello();
    // Not joined.
    n.signal(c, &room, None, 1);
    assert_eq!(error_code(&n.take(c)), Some(ErrorCode::UnknownRoom));
    // Unknown and own peer ids.
    n.signal(a, &room, Some(PeerId(4_000_000)), 1);
    assert_eq!(error_code(&n.take(a)), Some(ErrorCode::UnknownPeer));
    n.signal(a, &room, Some(pa), 1);
    assert_eq!(error_code(&n.take(a)), Some(ErrorCode::UnknownPeer));
    assert!(n.take(b).is_empty());
}

#[test]
fn a_signal_over_the_configured_body_limit_is_too_large() {
    let cfg = Config {
        signal_body: 2,
        ..Config::default()
    };
    let mut n = Net::new(cfg, 3);
    let (a, _) = n.connect_hello();
    let room = n.allocate(a);
    n.join(a, &room, None);
    n.signal(a, &room, None, 1);
    assert_eq!(error_code(&n.take(a)), Some(ErrorCode::TooLarge));
}

#[test]
fn a_repeated_signal_id_is_delivered_once_and_acked_twice() {
    let mut n = net();
    let (a, b, room, _, _) = pair(&mut n);
    let id = n.id();
    n.signal_with_id(a, &id, &room, None, 1);
    n.signal_with_id(a, &id, &room, None, 1);
    assert_eq!(signal_ids(&n.take(b)).len(), 1);
    assert_eq!(n.take(a).len(), 2);
}

#[test]
fn nameplate_lifecycle() {
    let mut n = net();
    let (a, _) = n.connect_hello();
    let (b, _) = n.connect_hello();
    // Never allocated.
    let unknown = postapad_protocol::Nameplate::from_number(4242)
        .unwrap()
        .room();
    assert_eq!(
        error_code(&n.join(a, &unknown, None)),
        Some(ErrorCode::UnknownRoom)
    );
    // Allocated, then closed by a member: the next join is expired, the member stays.
    let room = n.allocate(a);
    joined(&n.join(a, &room, None));
    let id = n.id();
    n.send(
        a,
        &format!(r#"{{"t":"close-nameplate","id":"{id}","room":"{room}"}}"#),
    );
    assert!(matches!(n.take(a).as_slice(), [RelayMessage::Ack(_)]));
    assert_eq!(
        error_code(&n.join(b, &room, None)),
        Some(ErrorCode::NameplateExpired)
    );
    n.signal(a, &room, None, 1);
    assert!(matches!(n.take(a).as_slice(), [RelayMessage::Ack(_)]));
    // A non-member cannot close it.
    let room2 = n.allocate(b);
    let id = n.id();
    n.send(
        b,
        &format!(r#"{{"t":"close-nameplate","id":"{id}","room":"{room2}"}}"#),
    );
    assert_eq!(error_code(&n.take(b)), Some(ErrorCode::UnknownRoom));
}

#[test]
fn a_nameplate_runs_out_after_its_ttl_and_the_number_is_reserved_a_while_longer() {
    let mut n = net_long();
    let (a, _) = n.connect_hello();
    let room = n.allocate(a);
    n.now += 599_000;
    let (b, _) = n.connect_hello();
    joined(&n.join(b, &room, None));
    n.advance(2_000);
    let (c, _) = n.connect_hello();
    assert_eq!(
        error_code(&n.join(c, &room, None)),
        Some(ErrorCode::NameplateExpired)
    );
    n.advance(700_000);
    let (d, _) = n.connect_hello();
    assert_eq!(
        error_code(&n.join(d, &room, None)),
        Some(ErrorCode::UnknownRoom)
    );
}

#[test]
fn allocated_reply_carries_the_ttl() {
    let mut n = net();
    let (a, _) = n.connect_hello();
    let id = n.id();
    n.send(a, &format!(r#"{{"t":"allocate","id":"{id}"}}"#));
    let RelayMessage::Allocated(al) = &n.take(a)[0] else {
        panic!()
    };
    assert_eq!(al.ttl_sec, 600);
    assert!((1..=9999).contains(&al.nameplate.number()));
}

#[test]
fn a_third_peer_finds_the_room_full() {
    let mut n = net();
    let (_, _, room, _, _) = pair(&mut n);
    let (c, _) = n.connect_hello();
    assert_eq!(
        error_code(&n.join(c, &room, None)),
        Some(ErrorCode::RoomFull)
    );
}

#[test]
fn pair_rooms_are_created_on_first_join_and_dropped_when_empty() {
    let mut n = net();
    let (a, _) = n.connect_hello();
    let room = postapad_protocol::RoomId::pair(&[9u8; 32]);
    joined(&n.join(a, &room, None));
    assert_eq!(n.relay.stats().rooms, 1);
    let id = n.id();
    n.send(
        a,
        &format!(r#"{{"t":"leave","id":"{id}","room":"{room}"}}"#),
    );
    assert!(matches!(n.take(a).as_slice(), [RelayMessage::Ack(_)]));
    assert_eq!(n.relay.stats().rooms, 0);
    // Leaving again (same id or a new one) is still an ack.
    n.send(
        a,
        &format!(r#"{{"t":"leave","id":"{id}","room":"{room}"}}"#),
    );
    assert!(matches!(n.take(a).as_slice(), [RelayMessage::Ack(_)]));
}

#[test]
fn a_dropped_connection_holds_the_seat_and_resume_reclaims_it_with_a_fresh_token() {
    let mut n = net();
    let (a, b, room, (pa, ta), _) = pair(&mut n);
    n.disconnect(a);
    assert_eq!(peer_events(&n.take(b)), vec![(pa, PeerState::Away)]);
    // The seat is still counted: a stranger cannot take it.
    let (x, _) = n.connect_hello();
    assert_eq!(
        error_code(&n.join(x, &room, None)),
        Some(ErrorCode::RoomFull)
    );
    // Signals sent meanwhile are queued.
    let q1 = n.signal(b, &room, None, 1);
    let q2 = n.signal(b, &room, None, 2);
    n.take(b);
    n.advance(10_000);
    let (a2, _) = n.connect_hello();
    let reply = n.join(a2, &room, Some(&ta));
    let (peer, peers, ta2) = joined(&reply);
    assert_eq!(peer, pa, "same peer id");
    assert_ne!(ta2, ta, "fresh token");
    assert_eq!(peers.len(), 1);
    // joined first, then the queued signals in order.
    assert!(matches!(reply[0], RelayMessage::Joined(_)));
    assert_eq!(signal_ids(&reply), vec![q1, q2]);
    assert_eq!(peer_events(&n.take(b)), vec![(pa, PeerState::Resumed)]);
    // The old token no longer works: with the seat taken it is an ordinary (full-room) join.
    let (a3, _) = n.connect_hello();
    assert_eq!(
        error_code(&n.join(a3, &room, Some(&ta))),
        Some(ErrorCode::RoomFull)
    );
    // The newest token does (a takeover of the live seat; the old link is closed).
    let (_, _, ta3) = joined(&n.join(a3, &room, Some(&ta2)));
    assert_eq!(n.closed.get(&a2), Some(&CloseReason::Replaced));
    assert_ne!(ta3, ta2);
}

#[test]
fn the_seat_is_freed_after_the_hold_and_a_late_token_is_an_ordinary_join() {
    let mut n = net_long();
    let (a, b, room, (pa, ta), _) = pair(&mut n);
    n.disconnect(a);
    n.take(b);
    n.advance(59_999);
    assert!(peer_events(&n.take(b)).is_empty());
    n.advance(1);
    assert_eq!(peer_events(&n.take(b)), vec![(pa, PeerState::Left)]);
    let (a2, _) = n.connect_hello();
    let (peer, peers, _) = joined(&n.join(a2, &room, Some(&ta)));
    assert_ne!(peer, pa, "a new seat, not the old one");
    assert_eq!(peers.len(), 1);
}

#[test]
fn a_retried_join_with_a_lost_reply_reclaims_its_own_seat() {
    let mut n = net();
    let (a, _) = n.connect_hello();
    let room = n.allocate(a);
    let id = n.id();
    let (p1, _, _) = joined(&n.join_with_id(a, &id, &room, None));
    n.disconnect(a);
    let (a2, _) = n.connect_hello();
    let (p2, _, _) = joined(&n.join_with_id(a2, &id, &room, None));
    assert_eq!(p1, p2);
    assert_eq!(n.relay.stats().seats, 1);
}

#[test]
fn a_connection_keeps_its_one_seat_when_it_presents_another_seats_token() {
    let mut n = net();
    let room = postapad_protocol::RoomId::pair(&[3; 32]);
    let (a, _) = n.connect_hello();
    let (pa, _, ta) = joined(&n.join(a, &room, None));
    n.disconnect(a);
    let (a2, _) = n.connect_hello();
    let (p2, _, _) = joined(&n.join(a2, &room, None));
    assert_ne!(p2, pa);
    // The held seat's token does not give this connection a second seat in the room.
    let (p3, _, _) = joined(&n.join(a2, &room, Some(&ta)));
    assert_eq!(p3, p2);
    assert_eq!((n.relay.stats().seats, n.relay.stats().away), (2, 1));
    // Leaving drops its seat only; the audit after every step checks no seat points at the link.
    let id = n.id();
    n.send(
        a2,
        &format!(r#"{{"t":"leave","id":"{id}","room":"{room}"}}"#),
    );
    assert_eq!((n.relay.stats().seats, n.relay.stats().away), (1, 1));
}

#[test]
fn a_signal_retried_after_resume_is_not_delivered_twice() {
    let mut n = net();
    let (a, b, room, (_, ta), _) = pair(&mut n);
    let id = n.signal(a, &room, None, 5);
    assert_eq!(signal_ids(&n.take(b)).len(), 1);
    n.disconnect(a);
    n.take(b);
    let (a2, _) = n.connect_hello();
    joined(&n.join(a2, &room, Some(&ta)));
    n.take(b);
    n.signal_with_id(a2, &id, &room, None, 5);
    assert!(matches!(n.take(a2).as_slice(), [RelayMessage::Ack(_)]));
    assert!(signal_ids(&n.take(b)).is_empty());
}

#[test]
fn queue_overflow_drops_the_oldest_and_old_entries_expire() {
    let mut n = net();
    let (a, b, room, (_, ta), _) = pair(&mut n);
    n.disconnect(a);
    n.take(b);
    let ids: Vec<_> = (0..40u8).map(|i| n.signal(b, &room, None, i)).collect();
    n.take(b);
    assert_eq!(n.relay.stats().queued, 32);
    let (a2, _) = n.connect_hello();
    let got = signal_ids(&n.join(a2, &room, Some(&ta)));
    assert_eq!(
        got,
        ids[8..].to_vec(),
        "the 8 oldest were dropped, order kept"
    );

    // Age: queued signals older than 60 s are not delivered. (Hold is 60 s too, so use a longer one.)
    let cfg = Config {
        resume_ms: 300_000,
        idle_ms: 600_000,
        ..Config::default()
    };
    let mut n = Net::new(cfg, 2);
    let (a, b, room, (_, ta), _) = pair(&mut n);
    n.disconnect(a);
    n.take(b);
    let old = n.signal(b, &room, None, 1);
    n.advance(30_000);
    let fresh = n.signal(b, &room, None, 2);
    n.advance(35_000);
    let (a2, _) = n.connect_hello();
    let got = signal_ids(&n.join(a2, &room, Some(&ta)));
    assert_eq!(got, vec![fresh]);
    assert!(!got.contains(&old));
}

#[test]
fn rate_limits() {
    // Messages per connection: burst 60, then rate-limited with a wait.
    let mut n = net();
    let (c, _) = n.connect_hello();
    let mut limited = 0;
    for _ in 0..70 {
        let id = n.id();
        n.send(c, &format!(r#"{{"t":"ping","id":"{id}"}}"#));
        for m in n.take(c) {
            if let RelayMessage::Error(e) = m {
                assert_eq!(e.code, ErrorCode::RateLimited);
                assert!(e.retry_after_ms.unwrap() >= 1);
                limited += 1;
            }
        }
    }
    assert!((9..=11).contains(&limited), "{limited}");
    n.advance(1_000);
    let id = n.id();
    n.send(c, &format!(r#"{{"t":"ping","id":"{id}"}}"#));
    assert!(matches!(n.take(c).as_slice(), [RelayMessage::Pong(_)]));

    // Allocations per IP: a burst of 10, then rate-limited.
    let mut n = Net::new(
        Config {
            max_nameplates_per_conn: 100,
            max_nameplates_per_ip: 100,
            ..Config::default()
        },
        7,
    );
    let (c, _) = n.connect_hello();
    let mut codes = Vec::new();
    for _ in 0..12 {
        let id = n.id();
        n.send(c, &format!(r#"{{"t":"allocate","id":"{id}"}}"#));
        codes.push(error_code(&n.take(c)));
    }
    assert_eq!(
        codes
            .iter()
            .filter(|c| **c == Some(ErrorCode::RateLimited))
            .count(),
        2
    );

    // Sockets per IP: 8, the ninth is refused; other IPs are not affected.
    let mut n = net();
    for _ in 0..8 {
        n.connect_ip(5);
    }
    let nine = n.connect_ip(5);
    assert_eq!(n.closed.get(&nine), Some(&CloseReason::TooManyConnections));
    let other = n.connect_ip(6);
    assert!(!n.closed.contains_key(&other));
}

#[test]
fn idle_connections_are_closed_and_pings_keep_them_alive() {
    let mut n = net();
    let (idle, _) = n.connect_hello();
    let (live, _) = n.connect_hello();
    for _ in 0..4 {
        n.now += 20_000;
        let id = n.id();
        n.send(live, &format!(r#"{{"t":"ping","id":"{id}"}}"#));
        let o = n.relay.tick(n.now);
        n.apply(o);
    }
    assert_eq!(n.closed.get(&idle), Some(&CloseReason::Idle));
    assert!(!n.closed.contains_key(&live));
}

#[test]
fn next_deadline_follows_the_pending_work() {
    let mut n = net();
    assert_eq!(n.relay.next_deadline(), None);
    let c = n.connect();
    assert_eq!(n.relay.next_deadline(), Some(1_000 + 5_000));
    n.hello(c);
    assert_eq!(n.relay.next_deadline(), Some(1_000 + 60_000));
    n.disconnect(c);
    assert_eq!(n.relay.next_deadline(), None);
}

#[test]
fn the_state_survives_a_serde_round_trip() {
    let mut n = net();
    let (a, b, room, (pa, ta), _) = pair(&mut n);
    n.disconnect(a);
    n.take(b);
    n.signal(b, &room, None, 1);
    n.take(b);
    let json = serde_json::to_string(n.relay.state()).unwrap();
    let st: postapad_relay_core::State = serde_json::from_str(&json).unwrap();
    let mut n2 = net();
    n2.relay = Relay::with_state(
        Config::default(),
        Box::new(postapad_relay_core::PublicAuth),
        SeededEntropy::new(99),
        st,
    );
    n2.now = n.now;
    let (a2, _) = n2.connect_hello();
    let reply = n2.join(a2, &room, Some(&ta));
    let (peer, _, _) = joined(&reply);
    assert_eq!(peer, pa);
    assert_eq!(signal_ids(&reply).len(), 1);
}

#[test]
fn the_same_script_and_seed_give_the_same_transcript() {
    let run = || {
        let mut n = net();
        let (a, b, room, (_, ta), _) = pair(&mut n);
        n.signal(a, &room, None, 1);
        n.disconnect(a);
        n.signal(b, &room, None, 2);
        n.advance(5_000);
        let (a2, _) = n.connect_hello();
        n.join(a2, &room, Some(&ta));
        n.advance(200_000);
        n.transcript
    };
    assert_eq!(run(), run());
}

#[test]
fn signal_bodies_never_appear_in_debug_output() {
    let mut n = net();
    let (a, _b, room, _, _) = pair(&mut n);
    let body = postapad_protocol::Body::from_bytes(b"canary canary canary").unwrap();
    let id = n.id();
    n.send(
        a,
        &format!(
            r#"{{"t":"signal","id":"{id}","room":"{room}","body":"{}"}}"#,
            body.as_str()
        ),
    );
    let o = n.relay.tick(n.now);
    assert!(o.is_empty());
    let dbg = format!("{:?} {:?}", n.relay.state(), n.inbox);
    assert!(!dbg.contains(body.as_str()));
}

// ---- forwarder ---------------------------------------------------------------------------------

fn fwd_net(fc: ForwardConfig) -> Net {
    Net::new(
        Config {
            forward: Some(fc),
            ..Config::default()
        },
        11,
    )
}

fn frame(room: &postapad_protocol::RoomId, to: PeerId, len: usize) -> Vec<u8> {
    ForwardFrame {
        room_hash: room_hash(room),
        peer: to,
        payload: &vec![0xAB; len],
    }
    .encode()
    .unwrap()
}

#[test]
fn the_forwarder_is_off_by_default() {
    let mut n = net();
    let (a, b, room, _, (pb, _)) = pair(&mut n);
    n.send_bin(a, &frame(&room, pb, 10));
    assert_eq!(error_code(&n.take(a)), Some(ErrorCode::ForwardDisabled));
    assert!(!n.frames.contains_key(&b));
}

#[test]
fn the_forwarder_relays_ciphertext_and_swaps_the_peer_field() {
    let mut n = fwd_net(ForwardConfig::default());
    let c = n.connect();
    n.send(c, r#"{"t":"hello","v":1,"client":"x/1"}"#);
    let RelayMessage::Welcome(w) = n.take(c).remove(0) else {
        panic!()
    };
    assert!(w.forward);
    assert_eq!(w.limits.forward_payload, 65536);
    let (a, b, room, (pa, _), (pb, _)) = pair(&mut n);
    n.send_bin(a, &frame(&room, pb, 1000));
    let got = n.frames.remove(&b).unwrap();
    let f = ForwardFrame::decode(&got[0]).unwrap();
    assert_eq!(
        (f.peer, f.payload.len(), f.room_hash),
        (pa, 1000, room_hash(&room))
    );
    assert!(f.payload.iter().all(|x| *x == 0xAB));
}

#[test]
fn forwarder_errors_and_quotas() {
    let fc = ForwardConfig {
        payload_max: 100,
        room_day_bytes: 250,
        room_bytes_per_sec: 100,
        ..ForwardConfig::default()
    };
    let mut n = fwd_net(fc);
    let (a, b, room, _, (pb, _)) = pair(&mut n);
    let other = postapad_protocol::RoomId::pair(&[1u8; 32]);
    n.send_bin(a, &frame(&other, pb, 10));
    assert_eq!(error_code(&n.take(a)), Some(ErrorCode::UnknownRoom));
    n.send_bin(a, &frame(&room, PeerId(999_999), 10));
    assert_eq!(error_code(&n.take(a)), Some(ErrorCode::UnknownPeer));
    n.send_bin(a, &frame(&room, pb, 101));
    assert_eq!(error_code(&n.take(a)), Some(ErrorCode::TooLarge));
    n.send_bin(a, &[0x02, 0, 0]);
    assert_eq!(error_code(&n.take(a)), Some(ErrorCode::BadMessage));
    // 100 bytes per second: the second frame in the same instant is rate-limited.
    n.send_bin(a, &frame(&room, pb, 100));
    n.send_bin(a, &frame(&room, pb, 100));
    let m = n.take(a);
    assert_eq!(error_code(&m), Some(ErrorCode::RateLimited));
    n.now += 1_000;
    n.send_bin(a, &frame(&room, pb, 100));
    assert!(n.take(a).is_empty());
    // 250 bytes a day: the next 100 do not fit even after the rate window.
    n.now += 1_000;
    n.send_bin(a, &frame(&room, pb, 100));
    assert_eq!(error_code(&n.take(a)), Some(ErrorCode::QuotaExceeded));
    assert_eq!(n.frames.get(&b).unwrap().len(), 2);
    // A day later the quota is back.
    n.now += 86_400_000;
    n.send_bin(a, &frame(&room, pb, 100));
    assert!(n.take(a).is_empty());
    assert_eq!(n.frames.get(&b).unwrap().len(), 3);
}

#[test]
fn a_frame_to_an_away_peer_is_dropped_without_charge_or_error() {
    let mut n = fwd_net(ForwardConfig::default());
    let (a, b, room, _, (pb, _)) = pair(&mut n);
    n.disconnect(b);
    n.take(a);
    n.send_bin(a, &frame(&room, pb, 10));
    assert!(n.take(a).is_empty());
}

#[test]
fn binary_before_hello_is_fatal() {
    let mut n = fwd_net(ForwardConfig::default());
    let c = n.connect();
    n.send_bin(c, &[1, 2, 3]);
    assert!(n.closed.contains_key(&c));
}

// ---- golden frames -----------------------------------------------------------------------------

#[test]
fn every_golden_client_frame_gets_only_well_formed_canonical_replies() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../fixtures/protocol/client.ndjson");
    let text = std::fs::read_to_string(path).unwrap();
    let mut seen_reply = 0;
    for line in text.lines().filter(|l| !l.is_empty()) {
        let mut n = net();
        let (c, _) = n.connect_hello();
        let o = n.relay.on_text(n.now, c, line);
        for out in o {
            if let Output::Send { msg, .. } = out {
                let t = msg.to_text();
                assert_eq!(parse_relay(&t).unwrap().to_text(), t);
                seen_reply += 1;
            }
        }
        n.relay.audit().unwrap();
    }
    assert!(seen_reply >= 8);
}

#[test]
fn the_golden_hello_flow_matches_the_documented_example() {
    let mut n = net();
    let c = n.connect();
    n.send(c, r#"{"t":"hello","v":1,"client":"postapad-web/0.118.0"}"#);
    let t = n.take(c)[0].to_text();
    assert!(t.starts_with(r#"{"t":"welcome","v":1,"session":"s_"#));
    assert!(t.ends_with(r#""limits":{"signalBody":16384,"forwardPayload":0,"roomCapacity":2,"msgRate":20,"msgBurst":60,"idleSec":60,"resumeSec":60},"ice":[],"forward":false,"minClientV":1}"#));
}

// ---- caps (one client cannot use up the relay for everyone) ---------------------------------------

fn pair_room(n: u8) -> postapad_protocol::RoomId {
    postapad_protocol::RoomId::pair(&[n; 32])
}

#[test]
fn a_connection_may_only_sit_in_so_many_rooms() {
    let mut n = Net::new(
        Config {
            max_rooms_per_conn: 3,
            joins_per_min: 1000,
            ..Config::default()
        },
        7,
    );
    let (a, _) = n.connect_hello();
    for i in 0..3 {
        joined(&n.join(a, &pair_room(i), None));
    }
    assert_eq!(
        error_code(&n.join(a, &pair_room(9), None)),
        Some(ErrorCode::RateLimited)
    );
    // Leaving frees a place; a room the connection already sits in is not counted again.
    let id = n.id();
    n.send(
        a,
        &format!(r#"{{"t":"leave","id":"{id}","room":"{}"}}"#, pair_room(0)),
    );
    n.take(a);
    joined(&n.join(a, &pair_room(9), None));
    joined(&n.join(a, &pair_room(9), None));
}

#[test]
fn one_address_cannot_hold_more_than_its_share_of_seats() {
    let mut n = Net::new(
        Config {
            max_seats_per_ip: 4,
            max_rooms_per_conn: 2,
            joins_per_min: 1000,
            ..Config::default()
        },
        7,
    );
    // Three connections of one address: 2 + 2 seats, the third connection's join is refused.
    let c1 = n.connect_ip(5);
    n.hello(c1);
    let c2 = n.connect_ip(5);
    n.hello(c2);
    let c3 = n.connect_ip(5);
    n.hello(c3);
    joined(&n.join(c1, &pair_room(1), None));
    joined(&n.join(c1, &pair_room(2), None));
    joined(&n.join(c2, &pair_room(3), None));
    joined(&n.join(c2, &pair_room(4), None));
    assert_eq!(
        error_code(&n.join(c3, &pair_room(5), None)),
        Some(ErrorCode::RateLimited)
    );
    // Another address is not affected, and held seats still count against the first.
    let other = n.connect_ip(6);
    n.hello(other);
    joined(&n.join(other, &pair_room(5), None));
    n.disconnect(c1);
    let c4 = n.connect_ip(5);
    n.hello(c4);
    assert_eq!(
        error_code(&n.join(c4, &pair_room(6), None)),
        Some(ErrorCode::RateLimited)
    );
}

#[test]
fn nameplates_are_limited_per_connection_and_per_address() {
    let mut n = Net::new(
        Config {
            max_nameplates_per_conn: 2,
            max_nameplates_per_ip: 3,
            allocate_per_min: 100,
            ..Config::default()
        },
        7,
    );
    let a = n.connect_ip(5);
    n.hello(a);
    let b = n.connect_ip(5);
    n.hello(b);
    let try_allocate = |n: &mut Net, c| {
        let id = n.id();
        n.send(c, &format!(r#"{{"t":"allocate","id":"{id}"}}"#));
        n.take(c)
    };
    assert!(matches!(
        try_allocate(&mut n, a)[0],
        RelayMessage::Allocated(_)
    ));
    assert!(matches!(
        try_allocate(&mut n, a)[0],
        RelayMessage::Allocated(_)
    ));
    // Third on the same connection: refused with a wait.
    let r = try_allocate(&mut n, a);
    assert_eq!(error_code(&r), Some(ErrorCode::RateLimited));
    // Another connection of the same address gets one more, then the address cap applies.
    assert!(matches!(
        try_allocate(&mut n, b)[0],
        RelayMessage::Allocated(_)
    ));
    assert_eq!(
        error_code(&try_allocate(&mut n, b)),
        Some(ErrorCode::RateLimited)
    );
    // A different address is unaffected.
    let c = n.connect_ip(6);
    n.hello(c);
    assert!(matches!(
        try_allocate(&mut n, c)[0],
        RelayMessage::Allocated(_)
    ));
    // Codes expire, and then the address may allocate again.
    n.now += 601_000;
    let a2 = n.connect_ip(5);
    n.hello(a2);
    assert!(matches!(
        try_allocate(&mut n, a2)[0],
        RelayMessage::Allocated(_)
    ));
}

#[test]
fn a_used_code_frees_its_number_after_the_short_hold_not_a_whole_lifetime() {
    let mut n = Net::new(Config::default(), 7);
    let (a, _) = n.connect_hello();
    let room = n.allocate(a);
    joined(&n.join(a, &room, None));
    let id = n.id();
    n.send(
        a,
        &format!(r#"{{"t":"close-nameplate","id":"{id}","room":"{room}"}}"#),
    );
    n.take(a);
    let (b, _) = n.connect_hello();
    assert_eq!(
        error_code(&n.join(b, &room, None)),
        Some(ErrorCode::NameplateExpired)
    );
    n.advance(61_000);
    let (c, _) = n.connect_hello();
    assert_eq!(
        error_code(&n.join(c, &room, None)),
        Some(ErrorCode::UnknownRoom)
    );
}

#[test]
fn pairing_rooms_and_session_rooms_have_their_own_room_caps() {
    let mut n = Net::new(
        Config {
            max_rooms: 2,
            max_pairing_rooms: 1,
            joins_per_min: 1000,
            allocate_per_min: 1000,
            max_nameplates_per_conn: 10,
            max_nameplates_per_ip: 10,
            max_pairing_rooms_per_conn: 10,
            max_pairing_seats_per_ip: 10,
            ..Config::default()
        },
        7,
    );
    let ips = |n: &mut Net, ip| {
        let c = n.connect_ip(ip);
        n.hello(c);
        c
    };
    let (a, b, c) = (ips(&mut n, 1), ips(&mut n, 2), ips(&mut n, 3));
    joined(&n.join(a, &pair_room(1), None));
    joined(&n.join(b, &pair_room(2), None));
    assert_eq!(
        error_code(&n.join(c, &pair_room(3), None)),
        Some(ErrorCode::RateLimited)
    );
    // Session rooms being full does not stop a pairing.
    let room = n.allocate(c);
    joined(&n.join(c, &room, None));
    let room2 = n.allocate(c);
    assert_eq!(
        error_code(&n.join(c, &room2, None)),
        Some(ErrorCode::RateLimited)
    );
}

#[test]
fn the_whole_relay_holds_a_bounded_number_of_queued_signals() {
    let mut n = Net::new(
        Config {
            max_queued_total: 5,
            msg_burst: 1000,
            msg_rate: 1000,
            ..Config::default()
        },
        7,
    );
    let (a, b, room, _, _) = pair(&mut n);
    n.disconnect(a);
    n.take(b);
    for i in 0..5 {
        n.signal(b, &room, None, i);
        assert!(matches!(n.take(b).as_slice(), [RelayMessage::Ack(_)]));
    }
    n.signal(b, &room, None, 9);
    assert_eq!(error_code(&n.take(b)), Some(ErrorCode::RateLimited));
    assert_eq!(n.relay.stats().queued, 5);
}

#[test]
fn the_durable_state_leaves_out_what_changes_every_frame() {
    let mut n = net();
    let (a, b, room, _, _) = pair(&mut n);
    let before = serde_json::to_string(&n.relay.durable_state()).unwrap();
    // Pings, signals and the passing of time change timestamps, buckets and reply caches only.
    n.now += 10_000;
    let id = n.id();
    n.send(a, &format!(r#"{{"t":"ping","id":"{id}"}}"#));
    n.send(b, &format!(r#"{{"t":"ping","id":"{id}"}}"#));
    n.signal(a, &room, None, 1);
    let after = serde_json::to_string(&n.relay.durable_state()).unwrap();
    assert_eq!(before, after);
    // A new seat is a durable change.
    let (c, _) = n.connect_hello();
    n.join(c, &pair_room(1), None);
    assert_ne!(
        after,
        serde_json::to_string(&n.relay.durable_state()).unwrap()
    );
}

#[test]
fn a_relay_restored_from_the_durable_state_keeps_seats_and_drops_queues() {
    let mut n = net_long();
    let (a, b, room, (pa, ta), (_, _)) = pair(&mut n);
    n.disconnect(a);
    n.take(b);
    n.signal(b, &room, None, 1);
    n.take(b);
    let st: postapad_relay_core::State =
        serde_json::from_str(&serde_json::to_string(&n.relay.durable_state()).unwrap()).unwrap();
    let mut n2 = Net::new(
        Config {
            idle_ms: 600_000,
            ..Config::default()
        },
        1,
    );
    n2.relay = Relay::with_state(
        Config {
            idle_ms: 600_000,
            ..Config::default()
        },
        Box::new(postapad_relay_core::PublicAuth),
        SeededEntropy::new(99),
        st,
    );
    n2.now = n.now + 30_000;
    n2.relay.rebase(n2.now);
    // The surviving connection counts as just seen; the one that is gone can be closed by the host.
    assert_eq!(n2.relay.conn_ids(), vec![b]);
    // The seat is still reclaimable with its token; the queued signal was not kept.
    let (a2, _) = n2.connect_hello();
    let reply = n2.join(a2, &room, Some(&ta));
    assert_eq!(joined(&reply).0, pa);
    assert!(signal_ids(&reply).is_empty());
    // Peer ids handed out after the restore do not repeat earlier ones.
    assert!(n2.relay.audit().is_ok());
}

#[test]
fn the_forwarder_has_a_per_address_day_budget_across_rooms() {
    let fc = ForwardConfig {
        payload_max: 100,
        room_day_bytes: 10_000,
        room_bytes_per_sec: 10_000,
        ip_day_bytes: 250,
    };
    let mut n = fwd_net(fc);
    let mut errors = Vec::new();
    // Three rooms from one address (new rooms do not reset the budget).
    for i in 0..3u8 {
        let a = n.connect_ip(5);
        n.hello(a);
        let b = n.connect_ip(5);
        n.hello(b);
        let room = pair_room(i + 20);
        let (pa, _, _) = joined(&n.join(a, &room, None));
        let (pb, _, _) = joined(&n.join(b, &room, None));
        n.take(a);
        let _ = pa;
        n.send_bin(a, &frame(&room, pb, 100));
        errors.push(error_code(&n.take(a)));
    }
    assert_eq!(errors, vec![None, None, Some(ErrorCode::QuotaExceeded)]);
}

#[test]
fn an_abandoned_code_stops_counting_against_its_owner() {
    let mut n = Net::new(
        Config {
            max_nameplates_per_conn: 4,
            max_nameplates_per_ip: 2,
            allocate_per_min: 100,
            ..Config::default()
        },
        7,
    );
    // Open a code, join it, leave: the room empties, so the code ends. Done more often than the cap.
    let (a, _) = n.connect_hello();
    for _ in 0..4 {
        let room = n.allocate(a);
        joined(&n.join(a, &room, None));
        let id = n.id();
        n.send(
            a,
            &format!(r#"{{"t":"leave","id":"{id}","room":"{room}"}}"#),
        );
        n.take(a);
        // The code is over for anyone still holding it.
        let (b, _) = n.connect_hello();
        assert_eq!(
            error_code(&n.join(b, &room, None)),
            Some(ErrorCode::NameplateExpired)
        );
        n.disconnect(b);
    }
}

fn try_allocate(n: &mut Net, c: postapad_relay_core::ConnId) -> Vec<RelayMessage> {
    let id = n.id();
    n.send(c, &format!(r#"{{"t":"allocate","id":"{id}"}}"#));
    n.take(c)
}

fn restored(n: &Net, cfg: Config) -> Relay<SeededEntropy> {
    let st: postapad_relay_core::State =
        serde_json::from_str(&serde_json::to_string(&n.relay.durable_state()).unwrap()).unwrap();
    Relay::with_state(
        cfg,
        Box::new(postapad_relay_core::PublicAuth),
        SeededEntropy::new(99),
        st,
    )
}

#[test]
fn allocations_over_all_addresses_have_a_relay_wide_limit() {
    let cfg = Config {
        allocate_per_min: 1,
        allocate_total_per_min: 3,
        allocate_total_from_reserved: 0,
        ..Config::default()
    };
    let mut n = Net::new(cfg, 7);
    // One address over its own limit does not use up the relay-wide budget.
    let x = n.connect_ip(10);
    n.hello(x);
    assert!(matches!(
        try_allocate(&mut n, x)[0],
        RelayMessage::Allocated(_)
    ));
    for _ in 0..5 {
        assert_eq!(
            error_code(&try_allocate(&mut n, x)),
            Some(ErrorCode::RateLimited)
        );
    }
    let mut conns = Vec::new();
    for ip in 11..14 {
        let c = n.connect_ip(ip);
        n.hello(c);
        conns.push(c);
    }
    assert!(matches!(
        try_allocate(&mut n, conns[0])[0],
        RelayMessage::Allocated(_)
    ));
    assert!(matches!(
        try_allocate(&mut n, conns[1])[0],
        RelayMessage::Allocated(_)
    ));
    // The fourth address in the same minute is turned away with a wait, although it never asked.
    let r = try_allocate(&mut n, conns[2]);
    assert_eq!(error_code(&r), Some(ErrorCode::RateLimited));
    let wait = match &r[0] {
        RelayMessage::Error(e) => u64::from(e.retry_after_ms.unwrap()),
        other => panic!("expected an error, got {other:?}"),
    };
    assert!(wait > 0 && wait <= 20_000, "{wait}");
    n.advance(wait);
    assert!(matches!(
        try_allocate(&mut n, conns[2])[0],
        RelayMessage::Allocated(_)
    ));
}

/// Allocations by `conns`, `per_conn` each, in one instant; returns how many were refused.
fn allocate_each(n: &mut Net, conns: &[postapad_relay_core::ConnId], per_conn: usize) -> usize {
    let mut refused = 0;
    for &c in conns {
        for _ in 0..per_conn {
            match &try_allocate(n, c)[0] {
                RelayMessage::Allocated(_) => {}
                other => {
                    assert_eq!(
                        error_code(std::slice::from_ref(other)),
                        Some(ErrorCode::RateLimited)
                    );
                    refused += 1;
                }
            }
        }
    }
    refused
}

fn addresses(n: &mut Net, ips: std::ops::Range<u64>) -> Vec<postapad_relay_core::ConnId> {
    ips.map(|ip| {
        let c = n.connect_ip(ip);
        n.hello(c);
        c
    })
    .collect()
}

#[test]
fn a_few_addresses_at_their_own_limit_do_not_block_pairing_while_the_table_is_mostly_empty() {
    // Default limits, except enough open codes per address for each to use its whole minute.
    let cfg = Config {
        max_nameplates_per_conn: 64,
        max_nameplates_per_ip: 64,
        idle_ms: 600_000,
        ..Config::default()
    };
    let per_ip = cfg.allocate_per_min as usize;
    let total = cfg.allocate_total_per_min as usize;
    let mut n = Net::new(cfg, 7);
    // Enough addresses at their own limit to use the relay-wide budget up, several minutes running.
    let crowd = total.div_ceil(per_ip) + 1;
    let attackers = addresses(&mut n, 100..100 + crowd as u64);
    for _ in 0..3 {
        assert_eq!(allocate_each(&mut n, &attackers, per_ip), 0);
        // Each address is now at its own limit.
        assert_eq!(allocate_each(&mut n, &attackers, 1), crowd);
        // Someone else still gets a code.
        let other = addresses(&mut n, 1..2)[0];
        assert!(matches!(
            try_allocate(&mut n, other)[0],
            RelayMessage::Allocated(_)
        ));
        n.disconnect(other);
        n.advance(60_000);
    }
    // Below the mark the relay-wide bucket is never touched: nothing for a host to save.
    let saved = serde_json::to_value(n.relay.durable_state()).unwrap();
    assert!(saved["allocate_all"].is_null(), "{}", saved["allocate_all"]);
}

#[test]
fn the_relay_wide_limit_caps_allocations_once_the_table_fills_up() {
    let cfg = Config {
        allocate_per_min: 10,
        allocate_total_per_min: 5,
        allocate_total_from_reserved: 20,
        max_nameplates_per_conn: 64,
        max_nameplates_per_ip: 64,
        idle_ms: 600_000,
        ..Config::default()
    };
    let mut n = Net::new(cfg, 7);
    // Below the mark only the per-address limit counts: 2 addresses take 20 numbers.
    let first = addresses(&mut n, 10..12);
    assert_eq!(allocate_each(&mut n, &first, 10), 0);
    // From 20 reserved numbers on, 5 per minute over all addresses, however many there are.
    let more = addresses(&mut n, 20..30);
    assert_eq!(allocate_each(&mut n, &more, 1), 5);
    let r = try_allocate(&mut n, more[9]);
    let wait = match &r[0] {
        RelayMessage::Error(e) => u64::from(e.retry_after_ms.unwrap()),
        other => panic!("expected an error, got {other:?}"),
    };
    assert!(wait > 0 && wait <= 12_000, "{wait}");
    n.advance(wait);
    assert!(matches!(
        try_allocate(&mut n, more[9])[0],
        RelayMessage::Allocated(_)
    ));
    // A minute later the budget is back, and still capped.
    n.advance(60_000);
    assert_eq!(allocate_each(&mut n, &more, 1), 5);
}

#[test]
fn a_restore_does_not_refill_the_allocate_join_and_relay_wide_buckets() {
    let cfg = Config {
        allocate_per_min: 2,
        allocate_total_per_min: 3,
        allocate_total_from_reserved: 0,
        idle_ms: 600_000,
        ..Config::default()
    };
    let mut n = Net::new(cfg.clone(), 7);
    let a = n.connect_ip(5);
    n.hello(a);
    n.allocate(a);
    n.allocate(a);
    let saved = serde_json::to_string(&n.relay.durable_state()).unwrap();
    // A refused request moves no saved state: nothing to write.
    assert_eq!(
        error_code(&try_allocate(&mut n, a)),
        Some(ErrorCode::RateLimited)
    );
    n.now += 1_000;
    assert_eq!(
        error_code(&try_allocate(&mut n, a)),
        Some(ErrorCode::RateLimited)
    );
    assert_eq!(
        saved,
        serde_json::to_string(&n.relay.durable_state()).unwrap()
    );

    // The host sleeps and wakes a few seconds later: the address is still out of tokens.
    n.relay = restored(&n, cfg.clone());
    n.now += 5_000;
    n.relay.rebase(n.now);
    assert_eq!(
        error_code(&try_allocate(&mut n, a)),
        Some(ErrorCode::RateLimited)
    );
    // The relay-wide bucket also kept its level: one left of three.
    let b = n.connect_ip(6);
    n.hello(b);
    assert!(matches!(
        try_allocate(&mut n, b)[0],
        RelayMessage::Allocated(_)
    ));
    let c = n.connect_ip(7);
    n.hello(c);
    assert_eq!(
        error_code(&try_allocate(&mut n, c)),
        Some(ErrorCode::RateLimited)
    );
    // Once the minute has passed, the address may allocate again, across another restore.
    n.relay = restored(&n, cfg);
    n.now += 60_000;
    n.relay.rebase(n.now);
    assert!(matches!(
        try_allocate(&mut n, a)[0],
        RelayMessage::Allocated(_)
    ));
}

#[test]
fn a_restored_connection_keeps_its_idle_clock_from_its_mark() {
    use postapad_relay_core::SEEN_MARK_MS;
    let cfg = Config::default();
    let idle = cfg.idle_ms;
    let mut n = Net::new(cfg.clone(), 7);
    let opened = n.now;
    let (a, _) = n.connect_hello();
    let (b, _) = n.connect_hello();
    n.now += 12_345;
    let id = n.id();
    n.send(a, &format!(r#"{{"t":"ping","id":"{id}"}}"#));
    let last = n.now;
    let mark = n.relay.seen_mark(a).unwrap();
    assert!(mark <= last && last < mark + SEEN_MARK_MS);
    // The mark moves once per step, not with every frame.
    n.now += 1;
    let id = n.id();
    n.send(a, &format!(r#"{{"t":"ping","id":"{id}"}}"#));
    assert_eq!(n.relay.seen_mark(a), Some(mark));
    n.now = last;

    // Restored a while later (the host slept), from the marks kept beside the sockets.
    let mut r = restored(&n, cfg);
    let woke = last + 30_000;
    r.rebase(woke);
    r.restore_seen(woke, a, opened, mark);
    r.restore_seen(woke, b, opened, n.relay.seen_mark(b).unwrap());
    let due_a = mark + SEEN_MARK_MS + idle;
    assert!(
        due_a >= last + idle,
        "a live connection is never closed early"
    );
    let due_b = opened / SEEN_MARK_MS * SEEN_MARK_MS + SEEN_MARK_MS + idle;
    assert_eq!(r.next_deadline(), Some(due_b.min(due_a)));
    let out = r.tick(due_b - 1);
    assert!(out.is_empty(), "{out:?}");
    let out = r.tick(due_b);
    assert!(
        out.iter()
            .any(|o| matches!(o, Output::Close { conn, reason: CloseReason::Idle } if *conn == b)),
        "b was silent since it opened: {out:?}"
    );
    assert!(
        !out.iter()
            .any(|o| matches!(o, Output::Close { conn, .. } if *conn == a))
    );
    let out = r.tick(due_a);
    assert!(
        out.iter()
            .any(|o| matches!(o, Output::Close { conn, reason: CloseReason::Idle } if *conn == a))
    );
}
