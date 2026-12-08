//! Native tests of the host wrapper: persistence between events, configuration and address keys.

use std::fmt::Write;

use postapad_relay_cf::{Action, Host, build_auth, ip_key, parse_config};
use postapad_relay_core::{Config, PublicAuth, SeededEntropy, hash_token};

const HELLO: &str = r#"{"t":"hello","v":1,"client":"test/1"}"#;

fn host(snapshot: Option<&str>) -> Host<SeededEntropy> {
    Host::new(
        Config::default(),
        Box::new(PublicAuth),
        SeededEntropy::new(7),
        snapshot,
    )
    .unwrap()
}

fn texts(actions: &[Action], conn: u64) -> Vec<String> {
    actions
        .iter()
        .filter_map(|a| match a {
            Action::Send { conn: c, text } if *c == conn => Some(text.clone()),
            _ => None,
        })
        .collect()
}

fn field(json: &str, key: &str) -> String {
    let v: serde_json::Value = serde_json::from_str(json).unwrap();
    match &v[key] {
        serde_json::Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// Runs a pairing in two steps with a snapshot restore between every step: the host must not rely on
/// anything that lives only in memory.
#[test]
fn pairing_survives_a_restore_after_every_event() {
    let mut now = 1_000;
    let mut h = host(None);
    let (a, out) = h.open(now, "203.0.113.5");
    assert!(out.is_empty());

    let step = |h: &mut Host<SeededEntropy>,
                f: &dyn Fn(&mut Host<SeededEntropy>) -> Vec<Action>| {
        let out = f(h);
        let snap = h.snapshot();
        *h = host(Some(&snap));
        out
    };

    let out = step(&mut h, &|h| h.text(now, a, HELLO));
    assert_eq!(field(&texts(&out, a)[0], "t"), "welcome");

    now += 10;
    let out = step(&mut h, &|h| {
        h.text(
            now,
            a,
            r#"{"t":"allocate","id":"01JEX4Q8M2Z7T3V5W9Y0A1B2C3"}"#,
        )
    });
    let allocated = texts(&out, a);
    assert_eq!(field(&allocated[0], "t"), "allocated");
    let room = format!("nameplate:{}", field(&allocated[0], "nameplate"));

    let join = |id: &str| format!(r#"{{"t":"join","id":"{id}","room":"{room}"}}"#);
    now += 10;
    let out = step(&mut h, &|h| {
        h.text(now, a, &join("01JEX4Q8M3AB7CDEFGHJKMNPQR"))
    });
    assert_eq!(field(&texts(&out, a)[0], "t"), "joined");

    let (b, _) = h.open(now, "198.51.100.9");
    assert_ne!(a, b, "connection ids stay unique across a restore");
    let out = step(&mut h, &|h| h.text(now, b, HELLO));
    assert_eq!(field(&texts(&out, b)[0], "t"), "welcome");
    let out = step(&mut h, &|h| {
        h.text(now, b, &join("01JEX4Q8M4AB7CDEFGHJKMNPQR"))
    });
    assert_eq!(field(&texts(&out, b)[0], "t"), "joined");
    // The first peer is told, from restored state.
    assert_eq!(field(&texts(&out, a)[0], "t"), "peer");

    let signal = format!(
        r#"{{"t":"signal","id":"01JEX4Q8M5ZZZZZZZZZZZZZZZZ","room":"{room}","body":"c3Bha2U="}}"#
    );
    let out = step(&mut h, &|h| h.text(now, a, &signal));
    assert_eq!(field(&texts(&out, a)[0], "t"), "ack");
    assert_eq!(field(&texts(&out, b)[0], "t"), "signal");
}

#[test]
fn deadline_follows_the_state_and_tick_closes_a_silent_connection() {
    let mut h = host(None);
    assert_eq!(h.deadline(), None);
    let (a, _) = h.open(1_000, "203.0.113.5");
    let due = h
        .deadline()
        .expect("a connection without hello has a deadline");
    let snap = h.snapshot();
    let mut h = host(Some(&snap));
    // Clocks are not saved: a restored connection counts as just seen when the host rebases it, so its
    // limits run from the wake-up, not from the time of the old instance.
    let woke = 50_000;
    h.rebase(woke);
    let due = due - 1_000 + woke;
    assert_eq!(
        h.deadline(),
        Some(due),
        "the deadline runs from the restore"
    );
    assert!(h.tick(due - 1).is_empty());
    let out = h.tick(due);
    assert!(
        out.iter()
            .any(|x| matches!(x, Action::Close { conn, code: 1008 } if *conn == a))
    );
    assert_eq!(h.deadline(), None);
}

#[test]
fn bad_snapshots_are_refused_not_ignored() {
    for bad in [
        "",
        "{}",
        "not json",
        r#"{"v":1,"next_conn":1,"state":{}}"#,
        r#"{"v":3,"next_conn":1,"state":{}}"#,
    ] {
        assert!(
            Host::new(
                Config::default(),
                Box::new(PublicAuth),
                SeededEntropy::new(1),
                Some(bad)
            )
            .is_err(),
            "{bad}"
        );
    }
}

#[test]
fn ip_keys_group_ipv6_by_56_and_hide_the_address() {
    assert_eq!(ip_key("2001:db8:1:2::1"), ip_key("2001:db8:1:2:ffff::9"));
    // Every /64 of one /56 is one client; the next /56 is another.
    assert_eq!(ip_key("2001:db8:1:200::1"), ip_key("2001:db8:1:2ff::9"));
    assert_ne!(ip_key("2001:db8:1:200::1"), ip_key("2001:db8:1:300::1"));
    assert_eq!(ip_key("::ffff:203.0.113.5"), ip_key("203.0.113.5"));
    assert_ne!(ip_key("203.0.113.5"), ip_key("203.0.113.6"));
    assert_eq!(ip_key("garbage"), ip_key(""));
    let snap = {
        let mut h = host(None);
        h.open(1, "203.0.113.5");
        h.snapshot()
    };
    assert!(!snap.contains("203.0.113.5"));
}

#[test]
fn config_defaults_and_overrides() {
    let (c, token) = parse_config("").unwrap();
    assert!(!token);
    assert_eq!(c.room_capacity, Config::default().room_capacity);
    assert!(c.forward.is_none());

    let (c, token) = parse_config(
        r#"{"auth":"token","roomCapacity":4,"idleSec":90,"forward":{"payloadMax":1000},
            "allocateTotalPerMin":60,"allocateTotalFromReserved":2000,
            "ice":[{"urls":["stun:stun.example.org:3478"]}]}"#,
    )
    .unwrap();
    assert!(token);
    assert_eq!(c.room_capacity, 4);
    assert_eq!(c.allocate_total_per_min, 60);
    assert_eq!(c.allocate_total_from_reserved, 2000);
    assert_eq!(c.idle_ms, 90_000);
    assert_eq!(c.forward.unwrap().payload_max, 1000);
    assert_eq!(c.ice.len(), 1);

    assert!(
        parse_config(r#"{"romCapacity":4}"#).is_err(),
        "typos are errors"
    );
    assert!(parse_config(r#"{"auth":"open"}"#).is_err());
    assert!(parse_config("{").is_err());
}

#[test]
fn token_mode_checks_hashes_and_never_echoes_them() {
    let hex = hash_token("s3cret").iter().fold(String::new(), |mut s, b| {
        write!(s, "{b:02x}").unwrap();
        s
    });
    assert!(build_auth(true, &format!("{hex}\n")).is_ok());
    assert!(build_auth(true, "").is_ok(), "no hashes: nobody gets in");
    let Err(e) = build_auth(true, "zz-not-a-hash") else {
        panic!("a malformed hash must be refused");
    };
    assert!(!e.to_string().contains("zz-not-a-hash"));

    let mut h = Host::new(
        Config::default(),
        build_auth(true, &hex).unwrap(),
        SeededEntropy::new(3),
        None,
    )
    .unwrap();
    let (a, _) = h.open(1, "203.0.113.5");
    let out = h.text(2, a, HELLO);
    assert_eq!(field(&texts(&out, a)[0], "code"), "auth-required");
    assert!(
        out.iter()
            .any(|x| matches!(x, Action::Close { code: 1008, .. }))
    );
    let (b, _) = h.open(3, "203.0.113.5");
    let out = h.text(
        4,
        b,
        r#"{"t":"hello","v":1,"client":"t/1","auth":{"token":"s3cret"}}"#,
    );
    assert_eq!(field(&texts(&out, b)[0], "t"), "welcome");
}

/// Pairs two connections and returns the host, the connections, the room and the clock.
fn paired() -> (Host<SeededEntropy>, u64, u64, String, u64) {
    let mut now = 1_000;
    let mut h = host(None);
    let (a, _) = h.open(now, "203.0.113.5");
    h.text(now, a, HELLO);
    now += 10;
    let out = h.text(
        now,
        a,
        r#"{"t":"allocate","id":"01JEX4Q8M2Z7T3V5W9Y0A1B2C3"}"#,
    );
    let room = format!("nameplate:{}", field(&texts(&out, a)[0], "nameplate"));
    h.text(
        now,
        a,
        &format!(r#"{{"t":"join","id":"01JEX4Q8M3AB7CDEFGHJKMNPQR","room":"{room}"}}"#),
    );
    let (b, _) = h.open(now, "198.51.100.9");
    h.text(now, b, HELLO);
    h.text(
        now,
        b,
        &format!(r#"{{"t":"join","id":"01JEX4Q8M4AB7CDEFGHJKMNPQR","room":"{room}"}}"#),
    );
    (h, a, b, room, now)
}

#[test]
fn the_snapshot_only_changes_when_something_worth_saving_changed() {
    let (mut h, a, _b, room, mut now) = paired();
    let saved = h.snapshot();
    // Time passes, pings and signals flow: clocks, buckets, reply caches and live signals move.
    for i in 0..5u32 {
        now += 20_000;
        h.text(
            now,
            a,
            &format!(r#"{{"t":"ping","id":"01JEX4Q8M5ZZZZZZZZZZZZZZZ{i}"}}"#),
        );
        h.text(
            now,
            a,
            &format!(
                r#"{{"t":"signal","id":"01JEX4Q8M6ZZZZZZZZZZZZZZZ{i}","room":"{room}","body":"c3Bha2U="}}"#
            ),
        );
    }
    assert_eq!(h.snapshot(), saved, "no write needed");
    // A new connection is a change.
    h.open(now, "192.0.2.77");
    assert_ne!(h.snapshot(), saved);
}

#[test]
fn queued_signals_and_addresses_are_not_saved() {
    let (mut h, a, b, room, now) = paired();
    h.closed(now, a);
    let marker = "UVJTVFVWV1hZWjAxMjM0NTY3ODk=";
    h.text(
        now,
        b,
        &format!(
            r#"{{"t":"signal","id":"01JEX4Q8M7ZZZZZZZZZZZZZZZZ","room":"{room}","body":"{marker}"}}"#
        ),
    );
    let snap = h.snapshot();
    assert!(!snap.contains(marker), "a queued body is not stored");
    assert!(!snap.contains("203.0.113.5") && !snap.contains("198.51.100.9"));
}

#[test]
fn a_restored_host_keeps_live_connections_and_never_reuses_an_id() {
    let (h, a, b, _room, now) = paired();
    let snap = h.snapshot();
    let mut h2 = host(Some(&snap));
    // The restore happens a long while after the last event (the snapshot holds no timestamps).
    let later = now + 500_000;
    h2.rebase(later);
    let mut known = h2.conns();
    known.sort_unstable();
    assert_eq!(known, vec![a, b]);
    // A connection that was open when the snapshot was taken is not closed as idle at once.
    assert!(h2.tick(later + 1_000).is_empty());
    // Connection ids handed out after a restore are beyond anything an older instance may have given
    // out since the snapshot.
    let (c, _) = h2.open(later, "192.0.2.1");
    assert!(c > b + 1_000, "{c} vs {b}");
}

#[test]
fn a_silent_connection_times_out_across_wakes_from_its_attachment_mark() {
    let (h, a, b, _room, now) = paired();
    // What the Durable Object keeps in each socket attachment.
    let (mark_a, mark_b) = (h.seen_mark(a).unwrap(), h.seen_mark(b).unwrap());
    let snap = h.snapshot();
    // The object wakes over and over (a pings, b is dead); each wake restores the marks.
    let mut h = host(Some(&snap));
    let mut t = now;
    let mut mark_a = mark_a;
    let mut closed_b = None;
    for _ in 0..6 {
        t += 20_000;
        h = host(Some(&h.snapshot()));
        h.rebase(t);
        h.restore_seen(t, a, now, mark_a);
        h.restore_seen(t, b, now, mark_b);
        let out = h.tick(t);
        if out
            .iter()
            .any(|x| matches!(x, Action::Close { conn, code: 1000 } if *conn == b))
        {
            closed_b = Some(t);
            break;
        }
        assert!(out.is_empty(), "{out:?}");
        h.text(t, a, r#"{"t":"ping","id":"01JEX4Q8M9ZZZZZZZZZZZZZZZZ"}"#);
        mark_a = h.seen_mark(a).unwrap();
    }
    let closed_b = closed_b.expect("the silent connection was closed");
    assert!(closed_b - now <= 60_000 + 10_000 + 20_000, "{closed_b}");
    assert!(h.conns().contains(&a));
}

#[test]
fn a_wake_does_not_refill_the_per_address_allocate_limit() {
    let cfg = Config {
        allocate_per_min: 2,
        ..Config::default()
    };
    let make = |snap: Option<&str>| {
        Host::new(
            cfg.clone(),
            Box::new(PublicAuth),
            SeededEntropy::new(7),
            snap,
        )
        .unwrap()
    };
    let alloc = |h: &mut Host<SeededEntropy>, now, conn, i: u32| {
        let out = h.text(
            now,
            conn,
            &format!(r#"{{"t":"allocate","id":"01JEX4Q8MAZZZZZZZZZZZZZZ{i:02}"}}"#),
        );
        let m = &texts(&out, conn)[0];
        if field(m, "t") == "error" {
            field(m, "code")
        } else {
            field(m, "t")
        }
    };
    let mut h = make(None);
    let mut now = 1_000;
    // Two /64s of one /56 are one address.
    let (a, _) = h.open(now, "2001:db8:5:100::1");
    let (b, _) = h.open(now, "2001:db8:5:1ff::2");
    h.text(now, a, HELLO);
    h.text(now, b, HELLO);
    assert_eq!(alloc(&mut h, now, a, 0), "allocated");
    assert_eq!(alloc(&mut h, now, b, 1), "allocated");
    assert_eq!(alloc(&mut h, now, b, 2), "rate-limited");
    // The object sleeps and wakes a few seconds later: still out of tokens.
    let snap = h.snapshot();
    now += 3_000;
    let mut h = make(Some(&snap));
    h.rebase(now);
    assert_eq!(alloc(&mut h, now, a, 3), "rate-limited");
    // Another /56 is another address.
    let (c, _) = h.open(now, "2001:db8:5:200::1");
    h.text(now, c, HELLO);
    assert_eq!(alloc(&mut h, now, c, 4), "allocated");
    // A full minute later the address has its tokens back, across another wake.
    let snap = h.snapshot();
    now += 60_000;
    let mut h = make(Some(&snap));
    h.rebase(now);
    h.restore_seen(now, a, now, now);
    assert_eq!(alloc(&mut h, now, a, 5), "allocated");
}
