//! Runs every shared ledger vector (`fixtures/ledger/`, docs/LEDGER.md section 7) through the Rust
//! verifier: each case and vault case must give exactly the expected report.

use std::fs;
use std::path::{Path, PathBuf};

use postapad_core::ledger::{
    Appender, LedgerFile, NoteInput, RevisionInput, StoredRevision, VerifyInput, content_hash,
    entry_hash, plan_backfill, read_chain, verify_ledger, verify_vault,
};
use serde_json::Value;

fn vectors() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/ledger")
}

fn read_json(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

fn ids(manifest: &Value, key: &str) -> Vec<String> {
    manifest[key]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect()
}

fn text(v: &Value, key: &str) -> String {
    v[key].as_str().unwrap().to_string()
}

/// The optional inputs of a case or vault case (section 6).
fn input_of(c: &Value) -> VerifyInput {
    let strings = |key: &str| {
        c.get(key).map(|list| {
            list.as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap().to_string())
                .collect::<Vec<_>>()
        })
    };
    VerifyInput {
        revisions: c.get("revisions").map(|list| {
            list.as_array()
                .unwrap()
                .iter()
                .map(|r| RevisionInput {
                    note_id: text(r, "noteId"),
                    rev_id: text(r, "revId"),
                    text: text(r, "text").into_bytes(),
                })
                .collect()
        }),
        notes: c.get("notes").map(|list| {
            list.as_array()
                .unwrap()
                .iter()
                .map(|n| NoteInput {
                    note_id: text(n, "noteId"),
                    text: text(n, "text").into_bytes(),
                })
                .collect()
        }),
        anchors: strings("anchors").unwrap_or_default(),
        note_ids: strings("noteIds"),
        unreadable_heads: strings("unreadableHeads").unwrap_or_default(),
    }
}

/// SHA-256 of every line without its LF, including an incomplete last line.
fn line_hashes(bytes: &[u8]) -> Vec<Value> {
    let mut parts: Vec<&[u8]> = bytes.split(|b| *b == b'\n').collect();
    if parts.last().is_some_and(|p| p.is_empty()) {
        parts.pop();
    }
    parts.iter().map(|p| Value::String(entry_hash(p))).collect()
}

#[test]
fn every_case_gives_the_expected_report() {
    let dir = vectors();
    let manifest = read_json(&dir.join("manifest.json"));
    assert_eq!(manifest["format"], "postapad-ledger-vectors");
    assert_eq!(manifest["version"], 1);
    let cases = ids(&manifest, "cases");
    assert!(cases.len() >= 30, "too few cases: {}", cases.len());
    let mut failed = Vec::new();
    for id in &cases {
        let c = read_json(&dir.join("cases").join(format!("{id}.json")));
        let bytes = fs::read(dir.join("cases").join(text(&c, "ledger"))).unwrap();
        assert_eq!(
            Value::Array(line_hashes(&bytes)),
            c["lineHashes"],
            "{id}: line hashes"
        );
        let got = verify_ledger(&bytes, &text(&c, "ledgerId"), &input_of(&c)).to_json();
        if got != c["report"] {
            failed.push(format!("{id}\n  want {}\n  got  {got}", c["report"]));
        }
    }
    assert!(
        failed.is_empty(),
        "{} case(s) differ:\n{}",
        failed.len(),
        failed.join("\n")
    );
}

#[test]
fn every_vault_case_gives_the_expected_report() {
    let dir = vectors();
    let manifest = read_json(&dir.join("manifest.json"));
    let cases = ids(&manifest, "vaultCases");
    assert!(cases.len() >= 5, "too few vault cases: {}", cases.len());
    let mut failed = Vec::new();
    for id in &cases {
        let case_dir = dir.join("vault").join(id);
        let c = read_json(&case_dir.join("case.json"));
        let ledgers: Vec<LedgerFile> = c["ledgers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|l| {
                let bytes = fs::read(case_dir.join(text(l, "ledger"))).unwrap();
                assert_eq!(
                    Value::Array(line_hashes(&bytes)),
                    l["lineHashes"],
                    "{id}: line hashes"
                );
                LedgerFile {
                    ledger_id: text(l, "ledgerId"),
                    bytes,
                }
            })
            .collect();
        let got = verify_vault(&ledgers, &input_of(&c)).to_json();
        if got != c["report"] {
            failed.push(format!("{id}\n  want {}\n  got  {got}", c["report"]));
        }
    }
    assert!(
        failed.is_empty(),
        "{} vault case(s) differ:\n{}",
        failed.len(),
        failed.join("\n")
    );
}

#[test]
fn a_single_ledger_vault_matches_verify_ledger() {
    // Section 6.6: with one ledger the union rules give exactly the results of 6.3.
    let dir = vectors();
    let manifest = read_json(&dir.join("manifest.json"));
    for id in ids(&manifest, "cases") {
        let c = read_json(&dir.join("cases").join(format!("{id}.json")));
        let ledger_id = text(&c, "ledgerId");
        let mut input = input_of(&c);
        // Receipts of other ledgers are vault info items there, ledger info items here.
        input.anchors.clear();
        let bytes = fs::read(dir.join("cases").join(text(&c, "ledger"))).unwrap();
        let one = verify_ledger(&bytes, &ledger_id, &input);
        if one.chain != postapad_core::ledger::Chain::Intact {
            continue;
        }
        let vault = verify_vault(
            &[LedgerFile {
                ledger_id: ledger_id.clone(),
                bytes,
            }],
            &input,
        );
        let strip = |items: &[postapad_core::ledger::Item]| {
            items
                .iter()
                .map(|i| (i.code, i.note_id.clone(), i.rev_id.clone(), i.seq))
                // Entry-level items belong to the ledger's own report in a vault.
                .filter(|i| {
                    !matches!(
                        i.0,
                        "prune-mismatch" | "revision-rewritten" | "disappeared-while-not-recording"
                    )
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(strip(&vault.problems), strip(&one.problems), "{id}");
        assert_eq!(strip(&vault.info), strip(&one.info), "{id}");
    }
}

#[test]
fn catch_up_cases_re_plan_to_the_rest_of_the_ledger() {
    // Section 7: planning the catch-up of section 4.5 over the first `from` lines, with the case's
    // revisions present, and writing the events with `atMs` gives exactly the remaining lines.
    let dir = vectors();
    let manifest = read_json(&dir.join("manifest.json"));
    let mut seen = 0;
    for id in ids(&manifest, "vaultCases") {
        let case_dir = dir.join("vault").join(&id);
        let c = read_json(&case_dir.join("case.json"));
        let Some(catch_up) = c.get("catchUp") else {
            continue;
        };
        seen += 1;
        let ledger_id = text(catch_up, "ledgerId");
        let from = usize::try_from(catch_up["from"].as_u64().unwrap()).unwrap();
        let at_ms = catch_up["atMs"].as_u64().unwrap();
        let file = c["ledgers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|l| l["ledgerId"] == ledger_id.as_str())
            .unwrap();
        let bytes = fs::read(case_dir.join(text(file, "ledger"))).unwrap();
        // The byte offset just after line `from - 1`.
        let cut = bytes
            .iter()
            .enumerate()
            .filter(|(_, b)| **b == b'\n')
            .nth(from - 1)
            .map(|(i, _)| i + 1)
            .unwrap();
        let (prefix, rest) = bytes.split_at(cut);
        let (report, entries) = read_chain(prefix, &ledger_id);
        assert_eq!(report.verified, from, "{id}: prefix");
        let present: Vec<StoredRevision> = c["revisions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| StoredRevision {
                note_id: text(r, "noteId"),
                rev_id: text(r, "revId"),
                at: r["at"].as_i64().unwrap(),
                content_sha256: content_hash(text(r, "text").as_bytes()),
            })
            .collect();
        let mut appender = Appender::after(report.head.as_ref().unwrap());
        let mut planned = Vec::new();
        for event in plan_backfill(&entries, &present, at_ms) {
            planned.extend_from_slice(appender.line(&event).unwrap().as_bytes());
            planned.push(b'\n');
        }
        assert_eq!(
            String::from_utf8_lossy(&planned),
            String::from_utf8_lossy(rest),
            "{id}: catch-up lines"
        );
    }
    assert!(seen >= 1, "no vault case has catchUp");
}
