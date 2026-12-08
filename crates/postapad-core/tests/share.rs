//! Share bundle corpus runner (`fixtures/share/cases.json`, contract in
//! `fixtures/share/README.md`): the same cases the TypeScript suite runs. Every case runs; the
//! test fails listing every failing case id. Comparisons are byte-exact.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;

use postapad_core::share::{
    DosDateTime, SHARE_README_TEXT, ShareAttachmentInput, ShareBundle, ShareBundleInput,
    ShareConflictChoice, ShareItem, ShareNoteInput, ShareOpenResult, ShareVaultFileInput, ZipEntry,
    open_share_bundle, plan_share_import, sha256_hex, write_share_bundle, write_zip,
};
use serde_json::{Value, json};

fn base() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/share")
}

fn read(rel: &str) -> Vec<u8> {
    fs::read(base().join(rel)).unwrap_or_else(|e| panic!("read {rel}: {e}"))
}

fn cases() -> Value {
    serde_json::from_slice(&read("cases.json")).expect("cases.json is JSON")
}

fn s<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key]
        .as_str()
        .unwrap_or_else(|| panic!("{key} is not a string"))
}

fn list<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v[key].as_array().map_or(&[], Vec::as_slice)
}

fn items(list: &[ShareItem], id_key: Option<&str>) -> Value {
    Value::Array(
        list.iter()
            .map(|it| {
                let mut o = json!({ "path": it.path, "verdict": it.verdict.as_str() });
                if let Some(k) = id_key {
                    o[k] = json!(it.id);
                }
                o
            })
            .collect(),
    )
}

fn bundle_json(b: &ShareBundle) -> Value {
    json!({
        "status": "ok",
        "kind": "bundle",
        "created": b.manifest.created,
        "generator": b.manifest.generator,
        "notes": items(&b.notes, Some("id")),
        "attachments": items(&b.attachments, Some("noteId")),
        "vaultFiles": items(&b.vault_files, None),
        "unlisted": b.unlisted,
    })
}

fn open_json(r: &ShareOpenResult) -> Value {
    match r {
        ShareOpenResult::Invalid { error, .. } => {
            json!({ "status": "invalid", "error": error.as_str() })
        }
        ShareOpenResult::Plain { files } => json!({
            "status": "ok",
            "kind": "plain",
            "files": files.iter().map(|f| f.name.as_str()).collect::<Vec<_>>(),
        }),
        ShareOpenResult::Bundle(b) => bundle_json(b),
    }
}

fn run_section(section: &str, f: impl Fn(&Value) -> Result<(), String>) {
    let all = cases();
    let mut failures = Vec::new();
    let cases = list(&all, section);
    assert!(!cases.is_empty(), "no {section} cases");
    for c in cases {
        let id = s(c, "id");
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f(c)))
            .unwrap_or_else(|_| Err("panic".to_string()));
        if let Err(e) = r {
            failures.push(format!("{section}/{id}: {e}"));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn readme() {
    let rel = s(&cases(), "readme").to_string();
    assert_eq!(SHARE_README_TEXT.as_bytes(), read(&rel).as_slice());
}

fn pack_input(input: &Value) -> ShareBundleInput {
    ShareBundleInput {
        created: s(input, "created").into(),
        generator: s(input, "generator").into(),
        notes: list(input, "notes")
            .iter()
            .map(|n| ShareNoteInput {
                id: s(n, "id").into(),
                path: s(n, "path").into(),
                data: read(s(n, "source")),
            })
            .collect(),
        attachments: list(input, "attachments")
            .iter()
            .map(|a| ShareAttachmentInput {
                note_id: s(a, "noteId").into(),
                path: s(a, "path").into(),
                data: read(s(a, "source")),
            })
            .collect(),
        vault_files: list(input, "vaultFiles")
            .iter()
            .map(|f| ShareVaultFileInput {
                path: s(f, "path").into(),
                data: read(s(f, "source")),
            })
            .collect(),
    }
}

#[test]
fn pack() {
    run_section("pack", |c| {
        let got = write_share_bundle(&pack_input(&c["input"])).map_err(|e| e.0)?;
        let want = read(s(c, "output"));
        if got == want {
            Ok(())
        } else {
            let at = got.iter().zip(&want).position(|(a, b)| a != b);
            Err(format!(
                "bytes differ (got {} bytes, want {}, first difference at {at:?})",
                got.len(),
                want.len()
            ))
        }
    });
}

#[test]
fn open() {
    run_section("open", |c| {
        let got = open_json(&open_share_bundle(&read(s(c, "file"))));
        if got == c["expect"] {
            Ok(())
        } else {
            Err(format!("got {got}"))
        }
    });
}

#[test]
fn synthetic() {
    run_section("synthetic", |c| {
        let n = usize::try_from(c["manifestBytes"].as_u64().ok_or("manifestBytes")?)
            .map_err(|e| e.to_string())?;
        let zip = write_zip(
            &[ZipEntry {
                name: "postapad-share.json".into(),
                data: vec![b' '; n],
            }],
            DosDateTime {
                date: 0x5b88,
                time: 0,
            },
        )
        .map_err(|e| e.0)?;
        let got = open_json(&open_share_bundle(&zip));
        if got == c["expect"] {
            Ok(())
        } else {
            Err(format!("got {got}"))
        }
    });
}

#[test]
fn import() {
    run_section("import", |c| {
        let ShareOpenResult::Bundle(bundle) = open_share_bundle(&read(s(c, "bundle"))) else {
            return Err("bundle does not open as a bundle".into());
        };
        let existing: HashMap<String, String> = list(c, "existing")
            .iter()
            .map(|e| {
                let bytes = match e["source"].as_str() {
                    Some(src) => read(src),
                    None => s(e, "text").as_bytes().to_vec(),
                };
                (s(e, "id").to_ascii_uppercase(), sha256_hex(&bytes))
            })
            .collect();
        let choice = match s(c, "choice") {
            "keep-both" => ShareConflictChoice::KeepBoth,
            "skip" => ShareConflictChoice::Skip,
            other => return Err(format!("unknown choice {other}")),
        };
        let plan = plan_share_import(&bundle, &existing, choice);
        let got = json!({
            "conflicts": plan.conflicts,
            "notes": plan.notes.iter().map(|n| json!({ "path": n.path, "action": n.action.as_str() })).collect::<Vec<_>>(),
            "attachments": plan.attachments.iter().map(|a| json!({ "path": a.path, "action": a.action.as_str() })).collect::<Vec<_>>(),
            "vaultFiles": plan.vault_files.iter().map(|(p, _)| p.as_str()).collect::<Vec<_>>(),
            "refused": plan.refused.iter().map(|r| json!({ "list": r.list.as_str(), "path": r.path, "verdict": r.verdict.as_str() })).collect::<Vec<_>>(),
        });
        if got == c["expect"] {
            Ok(())
        } else {
            Err(format!("got {got}"))
        }
    });
}

#[test]
fn written_bundles_open_fully() {
    // Every pack case's own output opens with every item `ok` (a writer never produces a bundle
    // its reader would refuse, docs/SHARE.md section 8).
    run_section("pack", |c| {
        let bytes = write_share_bundle(&pack_input(&c["input"])).map_err(|e| e.0)?;
        let ShareOpenResult::Bundle(b) = open_share_bundle(&bytes) else {
            return Err("does not open as a bundle".into());
        };
        let all_ok = b
            .notes
            .iter()
            .chain(&b.attachments)
            .chain(&b.vault_files)
            .all(|i| i.verdict.as_str() == "ok");
        if all_ok && b.unlisted.is_empty() {
            Ok(())
        } else {
            Err(format!("{}", bundle_json(&b)))
        }
    });
}
