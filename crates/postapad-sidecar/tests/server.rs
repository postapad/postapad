mod common;

use common::Harness;
use postapad_sidecar::protocol::Limits;
use serde_json::{Value, json};

fn write_params(id: &str, text: &str) -> Value {
    json!({"id": id, "text": text, "expectedRev": "r0"})
}

#[test]
fn nothing_works_before_hello() {
    let mut h = Harness::start();
    h.req(5, 0, "$ping", &json!({}));
    let r = h.next();
    assert_eq!(r["error"]["code"], "not-ready");
    assert_eq!((r["id"].clone(), r["conn"].clone()), (json!(5), json!(0)));
    h.req(6, 1, "read", &json!({"id":"A"}));
    assert_eq!(h.next()["error"]["code"], "not-ready");
    h.finish();
}

#[test]
fn hello_reports_api_vault_and_limits_then_status() {
    let mut h = Harness::start();
    h.req(
        1,
        0,
        "$hello",
        &json!({"client":"test/0","accept":{"min":1,"max":1}}),
    );
    let r = h.next();
    assert_eq!(r["ok"], true);
    assert_eq!(r["result"]["sidecarApi"], 1);
    assert_eq!(r["result"]["vault"]["name"], "Test");
    assert_eq!(r["result"]["limits"]["maxFrameBytes"], 64 * 1024 * 1024);
    assert_eq!(
        h.next(),
        json!({"t":"status","vault":"read-only","watcher":"off"})
    );
    h.req(
        2,
        0,
        "$hello",
        &json!({"client":"test/0","accept":{"min":1,"max":1}}),
    );
    assert_eq!(h.next()["error"]["code"], "bad-params");
    h.finish();
}

#[test]
fn host_methods_only_on_connection_zero() {
    let mut h = Harness::start();
    h.hello_and_open(1);
    h.req(3, 1, "$ping", &json!({}));
    assert_eq!(h.next()["error"]["code"], "unknown-method");
    h.req(4, 1, "$cancel", &json!({"conn":1,"id":1}));
    assert_eq!(h.next()["error"]["code"], "unknown-method");
    h.req(5, 1, "frobnicate", &json!({}));
    assert_eq!(h.next()["error"]["code"], "unknown-method");
    h.req(6, 0, "$locate", &json!({"id":"A"}));
    assert_eq!(h.next()["result"]["path"], "A.md");
    h.finish();
}

#[test]
fn connections_open_close_and_are_never_reused() {
    let mut h = Harness::start();
    h.hello_and_open(1);
    h.req(3, 0, "$open", &json!({"conn":1}));
    assert_eq!(h.next()["error"]["code"], "already-exists");
    h.req(4, 2, "read", &json!({"id":"A"}));
    assert_eq!(h.next()["error"]["code"], "unavailable");
    h.req(5, 0, "$close", &json!({"conn":1}));
    assert_eq!(h.next()["ok"], true);
    h.req(6, 1, "read", &json!({"id":"A"}));
    assert_eq!(h.next()["error"]["code"], "unavailable");
    h.req(7, 0, "$close", &json!({"conn":1}));
    assert_eq!(h.next()["error"]["code"], "not-found");
    h.req(8, 0, "$open", &json!({"conn":1}));
    assert_eq!(h.next()["error"]["code"], "already-exists");
    h.finish();
}

#[test]
fn a_mutations_events_come_before_its_response() {
    let mut h = Harness::start();
    h.hello_and_open(1);
    h.req(10, 1, "create", &json!({"text":"hello"}));
    let evt = h.next();
    assert_eq!(
        evt,
        json!({"t":"evt","cause":1,"event":{"kind":"note","change":"created","id":"N1","rev":"r1"}})
    );
    let res = h.next();
    assert_eq!(
        (res["t"].clone(), res["id"].clone(), res["ok"].clone()),
        (json!("res"), json!(10), json!(true))
    );
    h.finish();
}

#[test]
fn events_are_written_before_an_error_response_too() {
    let mut h = Harness::start();
    h.hello_and_open(1);
    h.req(10, 1, "purge", &json!({"id":"A"}));
    assert_eq!(h.next()["event"]["change"], "purged");
    let res = h.next();
    assert_eq!(res["error"]["code"], "conflict");
    assert_eq!(res["error"]["currentRev"], "r9");
    h.finish();
}

#[test]
fn many_requests_run_in_arrival_order_with_events_in_mutation_order() {
    let mut h = Harness::start();
    h.hello_and_open(1);
    for i in 0..200_u64 {
        h.req(100 + i, 1, "write", &write_params(&format!("N{i}"), "t"));
    }
    let rest = h.finish();
    assert_eq!(rest.len(), 400);
    for (i, pair) in rest.chunks(2).enumerate() {
        assert_eq!(pair[0]["t"], "evt", "request {i}");
        assert_eq!(pair[0]["event"]["id"], format!("N{i}"));
        assert_eq!(
            (pair[1]["t"].clone(), pair[1]["id"].clone()),
            (json!("res"), json!(100 + i as u64))
        );
    }
    let applied = h.applied.lock().unwrap().clone();
    assert_eq!(
        applied,
        (0..200).map(|i| format!("N{i}")).collect::<Vec<_>>()
    );
}

#[test]
fn progress_frames_follow_their_chunks_events_and_precede_the_response() {
    let mut h = Harness::start();
    h.hello_and_open(1);
    h.req(
        10,
        1,
        "createMany",
        &json!({"items":[{"text":"a"},{"text":"b"}]}),
    );
    let kinds: Vec<String> = (0..5)
        .map(|_| {
            let v = h.next();
            v["t"].as_str().unwrap().to_string()
        })
        .collect();
    assert_eq!(kinds, ["evt", "progress", "evt", "progress", "res"]);
    h.finish();
}

#[test]
fn bad_frames_get_error_frames_and_the_process_survives() {
    let mut h = Harness::start();
    h.hello_and_open(1);
    h.send("this is not json");
    let r = h.next();
    assert_eq!(
        r,
        json!({"t":"res","id":null,"conn":null,"ok":false,
        "error":{"code":"bad-frame","message":"the frame is not a valid request"}})
    );
    h.send(r#"{"id":77,"conn":1,"method":"read","params":{},"extra":true}"#);
    let r = h.next();
    assert_eq!(
        (
            r["id"].clone(),
            r["conn"].clone(),
            r["error"]["code"].clone()
        ),
        (json!(77), Value::Null, json!("bad-frame"))
    );
    h.send(r#"{"id":78,"conn":1,"method":"read","params":[1]}"#);
    assert_eq!(h.next()["id"], 78);
    h.send(r#"{"id":79,"conn":1,"method":"read","params":{"id":1}}"#);
    let r = h.next();
    assert_eq!(
        (
            r["id"].clone(),
            r["conn"].clone(),
            r["error"]["code"].clone()
        ),
        (json!(79), json!(1), json!("bad-params"))
    );
    h.send("\r");
    h.send("");
    h.req(80, 1, "read", &json!({"id":"A"}));
    assert_eq!(h.next()["result"]["id"], "A");
    assert!(h.finish().is_empty());
}

#[test]
fn a_frame_split_across_writes_is_one_frame() {
    let mut h = Harness::start();
    h.hello_and_open(1);
    h.send_raw(br#"{"id":9,"conn":1,"meth"#);
    h.send_raw(br#"od":"read","params":{"id":"#);
    h.send_raw(b"\"A\"}}\n");
    assert_eq!(h.next()["result"]["id"], "A");
    h.finish();
}

#[test]
fn oversize_frames_are_answered_with_too_large_and_discarded() {
    let mut h = Harness::with(Limits::default(), Some(1000));
    h.hello_and_open(1);
    let big = format!(
        r#"{{"id":31,"conn":1,"method":"create","params":{{"text":"{}"}}}}"#,
        "x".repeat(1500)
    );
    h.send(&big);
    let r = h.next();
    assert_eq!(
        (
            r["id"].clone(),
            r["conn"].clone(),
            r["error"]["code"].clone()
        ),
        (json!(31), Value::Null, json!("too-large"))
    );
    h.send(&"y".repeat(3000));
    let r = h.next();
    assert_eq!(
        (r["id"].clone(), r["error"]["code"].clone()),
        (Value::Null, json!("too-large"))
    );
    h.req(32, 1, "read", &json!({"id":"A"}));
    assert_eq!(h.next()["id"], 32);
    h.finish();
}

#[test]
fn an_oversize_response_becomes_too_large() {
    let mut h = Harness::with(Limits::default(), Some(1000));
    h.hello_and_open(1);
    h.req(40, 1, "read", &json!({"id":"big"}));
    let r = h.next();
    assert_eq!(
        (
            r["id"].clone(),
            r["conn"].clone(),
            r["error"]["code"].clone()
        ),
        (json!(40), json!(1), json!("too-large"))
    );
    h.finish();
}

#[test]
fn verify_is_cancellable_and_does_not_block_the_writer() {
    let mut h = Harness::start();
    h.hello_and_open(1);
    h.req(50, 1, "verify", &json!({}));
    assert_eq!(h.next()["t"], "progress");
    h.req(51, 1, "read", &json!({"id":"A"}));
    assert_eq!(h.next()["id"], 51);
    h.req(52, 0, "$cancel", &json!({"conn":1,"id":50}));
    assert_eq!(h.next()["id"], 52);
    let r = h.next();
    assert_eq!(
        (r["id"].clone(), r["error"]["code"].clone()),
        (json!(50), json!("cancelled"))
    );
    h.finish();
}

#[test]
fn list_foreign_is_cancellable() {
    let mut h = Harness::start();
    h.hello_and_open(1);
    h.req(60, 1, "listForeign", &json!({}));
    h.req(61, 0, "$cancel", &json!({"conn":1,"id":60}));
    assert_eq!(h.next()["id"], 61);
    let r = h.next();
    assert_eq!(
        (r["id"].clone(), r["error"]["code"].clone()),
        (json!(60), json!("cancelled"))
    );
    h.finish();
}

#[test]
fn mutations_are_never_cancelled() {
    let mut h = Harness::start();
    h.hello_and_open(1);
    h.req(70, 1, "write", &write_params("N1", "block"));
    h.req(71, 0, "$cancel", &json!({"conn":1,"id":70}));
    assert_eq!(h.next()["id"], 71);
    h.release.send(()).unwrap();
    assert_eq!(h.next()["t"], "evt");
    let r = h.next();
    assert_eq!((r["id"].clone(), r["ok"].clone()), (json!(70), json!(true)));
    h.finish();
}

#[test]
fn cancelling_an_unknown_request_is_a_no_op() {
    let mut h = Harness::start();
    h.hello_and_open(1);
    h.req(80, 0, "$cancel", &json!({"conn":1,"id":999}));
    assert_eq!(h.next()["ok"], true);
    h.finish();
}

#[test]
fn closing_a_connection_does_not_abandon_queued_mutations() {
    let mut h = Harness::start();
    h.hello_and_open(1);
    h.req(90, 1, "write", &write_params("N1", "block"));
    h.req(91, 1, "write", &write_params("N2", "t"));
    h.req(92, 0, "$close", &json!({"conn":1}));
    assert_eq!(h.next()["id"], 92);
    h.release.send(()).unwrap();
    let rest = h.finish();
    let ids: Vec<&Value> = rest
        .iter()
        .filter(|v| v["t"] == "res")
        .map(|v| &v["id"])
        .collect();
    assert_eq!(ids, [&json!(90), &json!(91)]);
}

#[test]
fn end_of_input_finishes_queued_requests_then_exits_cleanly() {
    let mut h = Harness::start();
    h.hello_and_open(1);
    h.req(100, 1, "write", &write_params("N1", "block"));
    h.req(101, 1, "write", &write_params("N2", "t"));
    h.send_raw(br#"{"id":102,"conn":1,"meth"#); // a partial last frame
    h.release.send(()).unwrap();
    let rest = h.finish();
    // The reader answers the partial frame itself, so it may overtake the writer's responses.
    let mut res: Vec<(u64, Value)> = rest
        .iter()
        .filter(|v| v["t"] == "res")
        .map(|v| (v["id"].as_u64().unwrap(), v["ok"].clone()))
        .collect();
    res.sort_by_key(|r| r.0);
    assert_eq!(
        res,
        [(100, json!(true)), (101, json!(true)), (102, json!(false))],
        "queued work is answered; the partial frame is answered as bad-frame"
    );
}

#[test]
fn end_of_input_cancels_running_verify() {
    let mut h = Harness::start();
    h.hello_and_open(1);
    h.req(110, 1, "verify", &json!({}));
    assert_eq!(h.next()["t"], "progress");
    let rest = h.finish();
    assert_eq!(rest.len(), 1);
    assert_eq!(rest[0]["error"]["code"], "cancelled");
}

#[test]
fn too_many_requests_in_flight_get_busy() {
    let limits = Limits {
        max_in_flight_per_conn: 2,
        ..Limits::default()
    };
    let mut h = Harness::with(limits, None);
    h.hello_and_open(1);
    h.req(120, 1, "write", &write_params("N1", "block"));
    h.req(121, 1, "write", &write_params("N2", "t"));
    h.req(122, 1, "write", &write_params("N3", "t"));
    let r = h.next();
    assert_eq!(
        (
            r["id"].clone(),
            r["error"]["code"].clone(),
            r["error"]["detail"].clone()
        ),
        (json!(122), json!("unavailable"), json!("busy"))
    );
    h.release.send(()).unwrap();
    let rest = h.finish();
    assert_eq!(rest.iter().filter(|v| v["t"] == "res").count(), 2);
}

#[test]
fn the_log_never_holds_note_text_or_ids_of_content() {
    let mut h = Harness::start();
    h.hello_and_open(1);
    h.req(130, 1, "write", &write_params("N1", "SECRET-NOTE-TEXT"));
    h.send(r#"{"id":131,"conn":1,"method":"create","params":{"text":"SECRET-NOTE-TEXT"#);
    h.finish();
    let log = String::from_utf8(h.log.0.lock().unwrap().clone()).unwrap();
    assert!(!log.is_empty());
    assert!(!log.contains("SECRET"), "{log}");
    for line in log.lines() {
        let v: Value = serde_json::from_str(line).unwrap();
        assert!(v["level"].is_string() && v["msg"].is_string() && v["fields"].is_object());
    }
}
