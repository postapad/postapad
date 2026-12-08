//! `postapad ledger verify <vault>` over folder vaults built from the shared ledger vectors.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::{Value, json};

fn vault_case(id: &str) -> (PathBuf, Value) {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../fixtures/ledger/vault")
        .join(id);
    let case: Value = serde_json::from_slice(&fs::read(dir.join("case.json")).unwrap()).unwrap();
    (dir, case)
}

/// A folder vault holding the case's ledgers and revisions (no notes).
fn build(id: &str, name: &str) -> (PathBuf, Value) {
    let (dir, case) = vault_case(id);
    let root = std::env::temp_dir()
        .join(format!("postapad-cli-ledger-{}", std::process::id()))
        .join(name);
    let _ = fs::remove_dir_all(&root);
    let ledgers = root.join(".postapad/ledger");
    fs::create_dir_all(&ledgers).unwrap();
    for l in case["ledgers"].as_array().unwrap() {
        let file = l["ledger"].as_str().unwrap();
        fs::copy(dir.join(file), ledgers.join(file)).unwrap();
    }
    let mut by_note: std::collections::BTreeMap<String, Vec<Value>> =
        std::collections::BTreeMap::new();
    for (i, r) in case["revisions"].as_array().unwrap().iter().enumerate() {
        let note = r["noteId"].as_str().unwrap().to_string();
        let rev = r["revId"].as_str().unwrap();
        let folder = root.join(".postapad/revisions").join(&note);
        fs::create_dir_all(&folder).unwrap();
        fs::write(
            folder.join(format!("{rev}.md")),
            r["text"].as_str().unwrap(),
        )
        .unwrap();
        by_note.entry(note).or_default().push(json!({
            "id": rev, "at": i, "noteRev": "r", "size": 0, "reason": "manual",
        }));
    }
    for (note, revisions) in by_note {
        let index = json!({"v": 1, "next": 100, "revisions": revisions, "pruned": []});
        fs::write(
            root.join(".postapad/revisions")
                .join(note)
                .join("index.json"),
            index.to_string(),
        )
        .unwrap();
    }
    (root, case)
}

fn verify(root: &Path, extra: &[&str]) -> (i32, Value) {
    let out = Command::new(env!("CARGO_BIN_EXE_postapad"))
        .args(["ledger", "verify", "--json"])
        .args(extra)
        .arg(root)
        .output()
        .expect("run postapad");
    let report = serde_json::from_slice(&out.stdout).expect("JSON report");
    (out.status.code().unwrap_or(-1), report)
}

fn codes(items: &Value) -> Vec<&str> {
    items
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["code"].as_str().unwrap())
        .collect()
}

#[test]
fn an_intact_vault_exits_zero() {
    let (root, case) = build("vault-two-devices", "intact");
    let (code, report) = verify(&root, &[]);
    assert_eq!(code, 0, "{report}");
    assert_eq!(report["ok"], true);
    assert_eq!(report["ledgers"], case["report"]["ledgers"]);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn an_edited_revision_exits_one() {
    let (root, case) = build("vault-two-devices", "edited");
    let r = &case["revisions"][0];
    let file = root
        .join(".postapad/revisions")
        .join(r["noteId"].as_str().unwrap())
        .join(format!("{}.md", r["revId"].as_str().unwrap()));
    fs::write(file, "changed later\n").unwrap();
    let (code, report) = verify(&root, &[]);
    assert_eq!(code, 1);
    assert_eq!(codes(&report["problems"]), ["content-mismatch"]);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn receipts_and_head_files_are_checked() {
    let (root, case) = build("vault-two-devices", "receipts");
    let ledger = &case["report"]["ledgers"][0];
    let id = ledger["ledgerId"].as_str().unwrap();
    let head = &ledger["report"]["head"];
    let good = format!(
        "postapad-ledger {id} {} {} 2026-01-01T00:03:00.000Z",
        head["seq"],
        head["entryHash"].as_str().unwrap()
    );
    let (code, report) = verify(&root, &["--receipt", &good]);
    assert_eq!(code, 0, "{report}");

    let bad = format!(
        "postapad-ledger {id} 1 {} 2026-01-01T00:01:00Z",
        "0".repeat(64)
    );
    let (code, report) = verify(&root, &["--receipt", &bad]);
    assert_eq!(code, 1);
    assert_eq!(
        codes(&report["ledgers"][0]["report"]["problems"]),
        ["anchor-mismatch"]
    );

    // A head file is an anchor of its ledger: one past the end means the tail was cut off.
    let seq = head["seq"].as_u64().unwrap() + 1;
    fs::write(
        root.join(".postapad/ledger").join(format!("{id}.head")),
        format!("{seq} {}\n", "a".repeat(64)),
    )
    .unwrap();
    let (code, report) = verify(&root, &[]);
    assert_eq!(code, 1);
    assert_eq!(
        codes(&report["ledgers"][0]["report"]["problems"]),
        ["anchor-not-reached"]
    );
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn bad_usage_exits_two() {
    let out = Command::new(env!("CARGO_BIN_EXE_postapad"))
        .args(["ledger", "verify"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
}

#[test]
fn a_vault_without_a_ledger_exits_three() {
    let (root, case) = build("vault-two-devices", "no-ledger");
    for l in case["ledgers"].as_array().unwrap() {
        fs::remove_file(
            root.join(".postapad/ledger")
                .join(l["ledger"].as_str().unwrap()),
        )
        .unwrap();
    }
    let (code, report) = verify(&root, &[]);
    assert_eq!(code, 3, "{report}");
    assert_eq!(report["ledgers"], json!([]));
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn a_head_file_of_a_deleted_ledger_is_a_problem() {
    let (root, case) = build("vault-two-devices", "deleted-ledger");
    let ledger = &case["report"]["ledgers"][0];
    let id = ledger["ledgerId"].as_str().unwrap();
    let head = &ledger["report"]["head"];
    let ledger_dir = root.join(".postapad/ledger");
    fs::write(
        ledger_dir.join(format!("{id}.head")),
        format!("{} {}\n", head["seq"], head["entryHash"].as_str().unwrap()),
    )
    .unwrap();
    // One of the two ledgers is deleted; its head file stays behind.
    fs::remove_file(ledger_dir.join(format!("{id}.ledger"))).unwrap();
    let (code, report) = verify(&root, &[]);
    assert_eq!(code, 1, "{report}");
    assert!(codes(&report["problems"]).contains(&"anchor-ledger-missing"));

    // The same for a receipt the user pasted.
    fs::remove_file(ledger_dir.join(format!("{id}.head"))).unwrap();
    let receipt = format!(
        "postapad-ledger {id} 1 {} 2026-01-01T00:01:00Z",
        "0".repeat(64)
    );
    let (code, report) = verify(&root, &["--receipt", &receipt]);
    assert_eq!(code, 1, "{report}");
    assert!(codes(&report["problems"]).contains(&"anchor-ledger-missing"));
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn an_unreadable_head_file_is_a_problem() {
    let (root, case) = build("vault-two-devices", "bad-head");
    let id = case["report"]["ledgers"][0]["ledgerId"].as_str().unwrap();
    fs::write(
        root.join(".postapad/ledger").join(format!("{id}.head")),
        "not a head\n",
    )
    .unwrap();
    let (code, report) = verify(&root, &[]);
    assert_eq!(code, 1, "{report}");
    let problem = report["problems"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["code"] == "head-unreadable")
        .expect("head-unreadable problem");
    assert_eq!(problem["ledgerId"], id);
    let _ = fs::remove_dir_all(&root);
}
