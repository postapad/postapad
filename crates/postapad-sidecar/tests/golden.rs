//! Runs the golden frames in `fixtures/sidecar/golden` (one NDJSON file per frame kind, cut from a
//! real session over a vault with Korean names). Every line must parse into the typed frame and
//! serialize back to the same JSON; frames the sidecar writes must come back byte for byte. The
//! TypeScript client runs the same files (`packages/sidecar-client/test/golden.test.ts`).

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use postapad_sidecar::Params;
use postapad_sidecar::params::METHOD_NAMES;
use postapad_sidecar::protocol::{
    Limits, OutFrame, RequestFrame, ResFrame, SIDECAR_API, code, detail, parse_request,
};
use serde_json::Value;

fn golden() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/sidecar/golden")
}

fn lines(name: &str) -> Vec<String> {
    let raw = fs::read(golden().join(name)).unwrap();
    let text = String::from_utf8(raw).unwrap();
    assert!(text.ends_with('\n'), "{name}: last line has no newline");
    assert!(!text.contains('\r'), "{name}: carriage return");
    text.lines().map(str::to_string).collect()
}

fn vocabulary() -> Value {
    serde_json::from_slice(&fs::read(golden().join("vocabulary.json")).unwrap()).unwrap()
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|s| s.as_str().unwrap().to_string())
        .collect()
}

/// Every file of the directory, so a new frame kind cannot be added without a test.
#[test]
fn every_golden_file_is_known() {
    let mut names: Vec<String> = fs::read_dir(golden())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    assert_eq!(
        names,
        [
            "error.ndjson",
            "event.ndjson",
            "host-error.ndjson",
            "link.ndjson",
            "opening.ndjson",
            "progress.ndjson",
            "request.ndjson",
            "response.ndjson",
            "status.ndjson",
            "vocabulary.json",
        ]
    );
}

#[test]
fn requests_parse_into_typed_params_and_back() {
    let vocab = vocabulary();
    let mut seen = BTreeSet::new();
    for line in lines("request.ndjson") {
        let req = parse_request(line.as_bytes()).unwrap_or_else(|e| panic!("{line}: {e:?}"));
        assert!(
            line.starts_with(&format!("{{\"id\":{},", req.id)),
            "{line}: id first"
        );
        let params = Params::parse(&req.method, req.params.clone(), &Limits::default())
            .unwrap_or_else(|e| panic!("{line}: {e:?}"));
        assert_eq!(params.to_value(), req.params, "{line}: params round trip");
        let again: Value = serde_json::to_value(&req).unwrap();
        assert_eq!(
            again,
            serde_json::from_str::<Value>(&line).unwrap(),
            "{line}"
        );
        let back: RequestFrame = serde_json::from_value(again).unwrap();
        assert_eq!(back, req);
        seen.insert(req.method);
    }
    // Every method of the protocol appears at least once.
    let mut all = strings(&vocab["methods"]);
    all.extend(strings(&vocab["hostMethods"]));
    for m in &all {
        assert!(seen.contains(m), "no golden request for {m}");
    }
}

/// Frames the sidecar writes: typed parse, then the exact same bytes again.
fn round_trip(name: &str, tag: &str) -> Vec<OutFrame> {
    let mut frames = Vec::new();
    for line in lines(name) {
        let frame: OutFrame = serde_json::from_str(&line).unwrap_or_else(|e| panic!("{line}: {e}"));
        let v: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(v["t"], tag, "{name}: {line}");
        assert_eq!(
            serde_json::to_string(&frame).unwrap(),
            line,
            "{name}: bytes"
        );
        frames.push(frame);
    }
    assert!(!frames.is_empty(), "{name} is empty");
    frames
}

fn check_error(line: &OutFrame) {
    let OutFrame::Res(ResFrame::Err {
        id, conn, error, ..
    }) = line
    else {
        panic!("not an error: {line:?}");
    };
    assert!(
        code::ALL.contains(&error.code.as_str()),
        "code {}",
        error.code
    );
    if let Some(d) = &error.detail {
        assert!(detail::ALL.contains(&d.as_str()), "detail {d}");
    }
    // Only frames that could not be read lack the connection.
    if conn.is_none() {
        assert!(
            [code::BAD_FRAME, code::TOO_LARGE].contains(&error.code.as_str()),
            "{error:?}"
        );
    }
    if id.is_none() {
        assert!(conn.is_none());
    }
    assert!(!error.message.is_empty());
}

#[test]
fn responses_errors_and_host_errors_round_trip() {
    for f in round_trip("response.ndjson", "res") {
        assert!(matches!(f, OutFrame::Res(ResFrame::Ok { .. })), "{f:?}");
    }
    for name in ["error.ndjson", "host-error.ndjson"] {
        for f in round_trip(name, "res") {
            check_error(&f);
        }
    }
}

#[test]
fn events_use_the_shared_vocabulary() {
    let vocab = vocabulary();
    let mut kinds = BTreeSet::new();
    for f in round_trip("event.ndjson", "evt") {
        let OutFrame::Evt { event, .. } = f else {
            unreachable!()
        };
        let v = serde_json::to_value(&event).unwrap();
        let kind = v["kind"].as_str().unwrap().to_string();
        let changes = strings(&vocab["events"][&kind]);
        if kind == "reset" {
            assert!(v.get("change").is_none());
        } else {
            let change = v["change"].as_str().unwrap();
            assert!(changes.iter().any(|c| c == change), "{kind}/{change}");
        }
        kinds.insert(kind);
    }
    let all: BTreeSet<String> = vocab["events"]
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect();
    assert_eq!(kinds, all, "every event kind has a golden frame");
}

#[test]
fn progress_opening_and_status_round_trip() {
    for f in round_trip("progress.ndjson", "progress") {
        let OutFrame::Progress { handled, total, .. } = f else {
            unreachable!()
        };
        assert!(handled <= total);
    }
    let opening = round_trip("opening.ndjson", "opening");
    assert!(
        opening
            .iter()
            .any(|f| matches!(f, OutFrame::Opening { done: 0, total: 0 })),
        "a liveness frame"
    );
    for f in opening {
        let OutFrame::Opening { done, total } = f else {
            unreachable!()
        };
        assert!(done <= total);
    }
    round_trip("status.ndjson", "status");
}

#[test]
fn link_frames_are_host_only() {
    // The sidecar never writes them, so they are not sidecar frames.
    for line in lines("link.ndjson") {
        assert!(serde_json::from_str::<OutFrame>(&line).is_err(), "{line}");
    }
}

#[test]
fn rust_constants_match_the_vocabulary() {
    let vocab = vocabulary();
    assert_eq!(vocab["sidecarApi"], SIDECAR_API);
    assert_eq!(strings(&vocab["errorCodes"]), code::ALL);
    assert_eq!(strings(&vocab["errorDetails"]), detail::ALL);
    let mut all = strings(&vocab["methods"]);
    all.extend(strings(&vocab["hostMethods"]));
    assert_eq!(all, METHOD_NAMES);
    // Which methods are cancellable, read from the typed params of the golden requests.
    let mut cancellable = BTreeSet::new();
    for line in lines("request.ndjson") {
        let req = parse_request(line.as_bytes()).unwrap();
        let p = Params::parse(&req.method, req.params, &Limits::default()).unwrap();
        if p.is_cancellable() {
            cancellable.insert(req.method);
        }
    }
    let cancellable: Vec<String> = METHOD_NAMES
        .iter()
        .filter(|m| cancellable.contains(**m))
        .map(ToString::to_string)
        .collect();
    assert_eq!(cancellable, strings(&vocab["cancellableMethods"]));
}
