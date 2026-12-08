//! Runs the language-neutral frame fixtures in `fixtures/sidecar/frames`.

use std::fs;
use std::path::{Path, PathBuf};

use postapad_sidecar::Params;
use postapad_sidecar::protocol::{Limits, OutFrame, RequestFrame, parse_request};
use serde_json::Value;

fn dir(sub: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../fixtures/sidecar/frames")
        .join(sub)
}

fn files(sub: &str, suffix: &str) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = fs::read_dir(dir(sub))
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.file_name().unwrap().to_string_lossy().ends_with(suffix))
        .collect();
    v.sort();
    v
}

fn json(p: &Path) -> Value {
    serde_json::from_slice(&fs::read(p).unwrap()).unwrap()
}

#[test]
fn every_valid_frame_parses_and_serializes_back_to_the_same_json() {
    let mut methods = std::collections::BTreeSet::new();
    let paths = files("valid", ".json");
    assert!(paths.len() > 60);
    for p in paths {
        let fixture = json(&p);
        let frame = fixture["frame"].clone();
        let name = p.file_name().unwrap().to_string_lossy().into_owned();
        match fixture["direction"].as_str().unwrap() {
            "to-sidecar" => {
                let req: RequestFrame =
                    serde_json::from_value(frame.clone()).unwrap_or_else(|e| panic!("{name}: {e}"));
                let line = serde_json::to_vec(&frame).unwrap();
                assert!(parse_request(&line).is_ok(), "{name}");
                let params = Params::parse(&req.method, req.params.clone(), &Limits::default())
                    .unwrap_or_else(|e| panic!("{name}: {e:?}"));
                assert_eq!(params.to_value(), req.params, "{name}: params round trip");
                assert_eq!(serde_json::to_value(&req).unwrap(), frame, "{name}");
                methods.insert(req.method);
            }
            "from-sidecar" => {
                let out: OutFrame =
                    serde_json::from_value(frame.clone()).unwrap_or_else(|e| panic!("{name}: {e}"));
                assert_eq!(serde_json::to_value(&out).unwrap(), frame, "{name}");
            }
            other => panic!("{name}: direction {other}"),
        }
    }
    // Every method of the protocol appears as a request at least once.
    for m in [
        "list",
        "read",
        "readMany",
        "create",
        "createMany",
        "write",
        "move",
        "trash",
        "restore",
        "purge",
        "listGroups",
        "createGroup",
        "renameGroup",
        "deleteGroup",
        "trashGroup",
        "putBlob",
        "getBlob",
        "listBlobs",
        "listAllBlobs",
        "trashBlob",
        "restoreBlob",
        "readVaultFile",
        "writeVaultFile",
        "listVaultFiles",
        "trashVaultFile",
        "listRevisions",
        "readRevision",
        "saveRevision",
        "restoreRevision",
        "verify",
        "searchCandidates",
        "listForeign",
        "readForeign",
        "adoptForeign",
        "readLedger",
        "$hello",
        "$open",
        "$close",
        "$cancel",
        "$ping",
        "$locate",
        "$resolve",
    ] {
        assert!(methods.contains(m), "no fixture for {m}");
    }
}

#[test]
fn every_invalid_frame_fails_with_the_expected_code_and_id() {
    let paths = files("invalid", ".ndjson");
    assert!(paths.len() >= 10);
    for p in paths {
        let name = p.file_name().unwrap().to_string_lossy().into_owned();
        let expect = json(&p.with_extension("expect.json"));
        let raw = fs::read(&p).unwrap();
        let line = raw.strip_suffix(b"\n").expect("one line");
        assert!(!line.contains(&b'\n'), "{name}: more than one line");
        let (code, id) = match parse_request(line) {
            Err(r) => (r.error.code, r.id),
            Ok(req) => match Params::parse(&req.method, req.params, &Limits::default()) {
                Err(e) => (e.code, Some(req.id)),
                Ok(_) => panic!("{name}: accepted"),
            },
        };
        assert_eq!(Value::from(code), expect["code"], "{name}");
        assert_eq!(id.map_or(Value::Null, Value::from), expect["id"], "{name}");
    }
}
