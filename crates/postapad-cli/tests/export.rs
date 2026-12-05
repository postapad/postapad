//! `postapad verify` and `postapad stats` over the export fixtures (`fixtures/export/`), as a
//! folder and as the same files packed into a ZIP archive.

use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::Value;

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/export")
}

fn run(args: &[&str]) -> (i32, String) {
    let out = Command::new(env!("CARGO_BIN_EXE_postapad"))
        .args(args)
        .output()
        .expect("run postapad");
    (
        out.status.code().unwrap_or(-1),
        String::from_utf8(out.stdout).expect("utf-8 output"),
    )
}

fn json(args: &[&str]) -> (i32, Value) {
    let (code, out) = run(args);
    (code, serde_json::from_str(&out).expect("JSON output"))
}

fn crc32(data: &[u8]) -> u32 {
    let mut c = 0xffff_ffffu32;
    for &b in data {
        c ^= u32::from(b);
        for _ in 0..8 {
            c = if c & 1 == 1 {
                0xedb8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
        }
    }
    !c
}

/// Stored ZIP archive, the way the web app writes one.
fn zip(entries: &[(String, Vec<u8>)]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut central = Vec::new();
    for (name, data) in entries {
        let offset = out.len() as u32;
        let crc = crc32(data);
        let head = |sig: u32, version_made: bool| {
            let mut h = sig.to_le_bytes().to_vec();
            if version_made {
                h.extend(20u16.to_le_bytes());
            }
            h.extend(20u16.to_le_bytes());
            h.extend(0x0800u16.to_le_bytes());
            h.extend(0u16.to_le_bytes());
            h.extend([0u8; 4]);
            h.extend(crc.to_le_bytes());
            h.extend((data.len() as u32).to_le_bytes());
            h.extend((data.len() as u32).to_le_bytes());
            h.extend((name.len() as u16).to_le_bytes());
            h.extend(0u16.to_le_bytes());
            h
        };
        out.extend(head(0x0403_4b50, false));
        out.extend(name.as_bytes());
        out.extend(data);
        central.extend(head(0x0201_4b50, true));
        central.extend([0u8; 10]);
        central.extend(offset.to_le_bytes());
        central.extend(name.as_bytes());
    }
    let start = out.len() as u32;
    out.extend(&central);
    out.extend(0x0605_4b50u32.to_le_bytes());
    out.extend([0u8; 4]);
    out.extend((entries.len() as u16).to_le_bytes());
    out.extend((entries.len() as u16).to_le_bytes());
    out.extend((central.len() as u32).to_le_bytes());
    out.extend(start.to_le_bytes());
    out.extend(0u16.to_le_bytes());
    out
}

fn collect(dir: &Path, prefix: &str, out: &mut Vec<(String, Vec<u8>)>) {
    let mut names: Vec<_> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap())
        .collect();
    names.sort_by_key(std::fs::DirEntry::file_name);
    for e in names {
        let name = format!("{prefix}{}", e.file_name().to_string_lossy());
        if e.file_type().unwrap().is_dir() {
            collect(&e.path(), &format!("{name}/"), out);
        } else {
            out.push((name, std::fs::read(e.path()).unwrap()));
        }
    }
}

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("postapad-cli-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir.join(name)
}

fn zip_of(folder: &str, name: &str) -> PathBuf {
    let mut entries = Vec::new();
    collect(&fixtures().join(folder), "", &mut entries);
    let path = scratch(name);
    std::fs::write(&path, zip(&entries)).unwrap();
    path
}

fn codes(v: &Value) -> Vec<String> {
    let mut c: Vec<String> = v["problems"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["code"].as_str().unwrap().to_string())
        .collect();
    c.sort();
    c.dedup();
    c
}

#[test]
fn good_folder_verifies() {
    let dir = fixtures().join("good");
    let (code, v) = json(&["verify", "--json", dir.to_str().unwrap()]);
    assert_eq!(code, 0, "{v}");
    assert_eq!(v["ok"], true);
    assert_eq!(v["notes"], 2);
    assert_eq!(v["attachments"], 1);
    assert_eq!(v["problems"].as_array().unwrap().len(), 0);
    let (code, text) = run(&["verify", dir.to_str().unwrap()]);
    assert_eq!(code, 0);
    assert!(text.starts_with("ok: 2 notes"), "{text}");
}

#[test]
fn good_zip_gives_the_same_reports_as_the_folder() {
    let dir = fixtures().join("good");
    let z = zip_of("good", "good.zip");
    for cmd in ["verify", "stats"] {
        let a = run(&[cmd, "--json", dir.to_str().unwrap()]);
        let b = run(&[cmd, "--json", z.to_str().unwrap()]);
        assert_eq!(a, b, "{cmd}");
        assert_eq!(a.0, 0);
    }
}

#[test]
fn stats_counts() {
    let dir = fixtures().join("good");
    let (code, v) = json(&["stats", "--json", dir.to_str().unwrap()]);
    assert_eq!(code, 0);
    assert_eq!(v["notes"], 2);
    assert_eq!(v["groups"], 1);
    assert_eq!(v["labels"]["defined"], 3);
    assert_eq!(v["labels"]["open"], 1);
    assert_eq!(v["labels"]["resolved"], 1);
    assert_eq!(v["checkboxes"]["open"], 2);
    assert_eq!(v["checkboxes"]["done"], 2);
    assert_eq!(v["checkboxes"]["doneWithStamp"], 1);
    assert_eq!(v["checkboxes"]["doneWithoutStamp"], 1);
    assert_eq!(v["links"]["note"], 2);
    assert_eq!(v["links"]["url"], 1);
    assert_eq!(v["links"]["broken"], 0);
    assert_eq!(v["attachments"]["count"], 1);
    assert_eq!(v["attachments"]["bytes"], 10);
    assert!(v["bytes"]["total"].as_u64().unwrap() > 500);
    let (_, text) = run(&["stats", dir.to_str().unwrap()]);
    assert!(text.contains("notes:        2"), "{text}");
}

#[test]
fn bad_folder_fails_with_every_problem() {
    let dir = fixtures().join("bad");
    let (code, v) = json(&["verify", "--json", dir.to_str().unwrap()]);
    assert_eq!(code, 1);
    assert_eq!(v["ok"], false);
    assert_eq!(
        codes(&v),
        ["embed-missing", "id-duplicate", "id-missing", "link-broken"]
    );
    let broken = v["problems"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["code"] == "link-broken")
        .unwrap();
    assert_eq!(broken["path"], "Broken.md");
    assert_eq!(broken["line"], 6);
    let (_, s) = json(&["stats", "--json", dir.to_str().unwrap()]);
    assert_eq!(s["links"]["broken"], 2);
}

#[test]
fn damaged_zip_entries_are_reported() {
    let note = |id: &str| format!("---\nid: {id}\n---\n# A\n").into_bytes();
    let mut entries = vec![
        ("a:b.md".to_string(), note("01JFD3R0000000000000000005")),
        ("ok.md".to_string(), note("01JFD3R0000000000000000006")),
        (
            "attachments/01JFD3R0000000000000000006/x.bin".to_string(),
            vec![1, 2, 3],
        ),
    ];
    let mut bytes = zip(&entries);
    // Flip a byte of the attachment data: its checksum no longer matches.
    let at = bytes.windows(3).position(|w| w == [1, 2, 3]).unwrap();
    bytes[at] = 9;
    let path = scratch("damaged.zip");
    std::fs::write(&path, &bytes).unwrap();
    let (code, v) = json(&["verify", "--json", path.to_str().unwrap()]);
    assert_eq!(code, 1);
    assert_eq!(codes(&v), ["filename-invalid", "filename-mismatch", "read"]);

    entries.clear();
    let path = scratch("empty.zip");
    std::fs::write(&path, zip(&entries)).unwrap();
    let (code, v) = json(&["verify", "--json", path.to_str().unwrap()]);
    assert_eq!(code, 1);
    assert_eq!(codes(&v), ["no-notes"]);
}

#[test]
fn usage_errors_exit_2() {
    assert_eq!(run(&["verify"]).0, 2);
    assert_eq!(run(&["stats", "/no/such/path"]).0, 2);
}
