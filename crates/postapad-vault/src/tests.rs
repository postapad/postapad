//! Vault tests on real temporary folders.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use crate::api::{
    CancelFlag, CreateItem, ErrorCode, Events, ForeignReason, GroupChange, ListScope, NoteChange,
    ReconcileScope, Vault, WireEvent,
};
use crate::folder::{FolderVault, OpenError, OpenOptions};
use crate::fsops::{ReplaceError, failpoint, replace_atomic, token};
use crate::sha256::sha256;

struct Temp(PathBuf);

fn cache_of(root: &Path) -> PathBuf {
    root.with_file_name(format!(
        "{}-cache",
        root.file_name().unwrap().to_string_lossy()
    ))
}

impl Temp {
    fn new() -> Temp {
        let p = std::env::temp_dir().join(format!("postapad-vault-test-{}", token()));
        fs::create_dir_all(&p).unwrap();
        Temp(fs::canonicalize(&p).unwrap())
    }
    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(cache_of(&self.0));
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn id(n: u32) -> String {
    format!("01JFD3Q8ZK7W2N5V9XGMRT{n:04}")
}

fn note(n: u32, title: &str, body: &str) -> String {
    format!("---\nid: {}\ntitle: {title}\n---\n{body}", id(n))
}

fn open(t: &Temp) -> FolderVault {
    FolderVault::open(
        t.path(),
        OpenOptions {
            cache_dir: Some(cache_of(t.path())),
            ..OpenOptions::default()
        },
    )
    .expect("open")
}

fn ev() -> Events {
    Events::new(1)
}

fn tree(root: &Path) -> BTreeMap<String, Vec<u8>> {
    fn walk(dir: &Path, rel: &str, out: &mut BTreeMap<String, Vec<u8>>) {
        for item in fs::read_dir(dir).unwrap().flatten() {
            let name = item.file_name().to_string_lossy().into_owned();
            let r = if rel.is_empty() {
                name.clone()
            } else {
                format!("{rel}/{name}")
            };
            let ft = item.file_type().unwrap();
            if ft.is_dir() {
                out.insert(format!("{r}/"), Vec::new());
                walk(&item.path(), &r, out);
            } else if ft.is_file() && r != ".postapad/lock" {
                out.insert(r, fs::read(item.path()).unwrap());
            } else if !ft.is_file() {
                out.insert(format!("{r}@link"), Vec::new());
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(root, "", &mut out);
    out
}

fn code<T>(r: crate::api::VResult<T>) -> ErrorCode {
    match r {
        Ok(_) => panic!("expected an error"),
        Err(e) => e.code,
    }
}

#[test]
fn crate_name_is_set() {
    assert_eq!(crate::CRATE_NAME, "postapad-vault");
}

// ---- path confinement ----

const BAD_GROUPS: &[&str] = &[
    "../x",
    "a/../../x",
    "a/./b",
    "/etc",
    "\\\\server\\share\\x",
    "\\\\?\\C:\\x",
    "C:\\x",
    "C:x",
    "c:/x",
    "a\\b",
    "a:b",
    "a/b:stream",
    "a\0b",
    "a\u{1}b",
    "con",
    "CON.txt",
    "nul.md",
    "LPT9",
    "a.",
    "a ",
    " a",
    ".hidden",
    "attachments",
    "ATTACHMENTS/x",
    "a//b",
    "a/",
];

#[test]
fn confinement_rejects_every_listed_group_and_leaves_the_vault_unchanged() {
    let t = Temp::new();
    let mut v = open(&t);
    v.create(&mut ev(), &note(1, "Seed", "x"), "keep").unwrap();
    let before = tree(t.path());
    let long_segment = "a".repeat(256);
    let long_path = vec!["abcdefghij"; 103].join("/");
    let mut bad: Vec<String> = BAD_GROUPS.iter().map(|s| (*s).to_string()).collect();
    bad.push(long_segment);
    bad.push(long_path);
    for g in &bad {
        let mut e = ev();
        assert_eq!(
            code(v.create(&mut e, &note(2, "N", "y"), g)),
            ErrorCode::InvalidInput,
            "create {g:?}"
        );
        assert_eq!(
            code(v.move_note(&mut e, &id(1), g, None)),
            ErrorCode::InvalidInput,
            "move {g:?}"
        );
        assert_eq!(
            code(v.create_group(&mut e, g)),
            ErrorCode::InvalidInput,
            "createGroup {g:?}"
        );
        assert_eq!(
            code(v.rename_group(&mut e, "keep", g)),
            ErrorCode::InvalidInput,
            "rename {g:?}"
        );
        assert_eq!(
            code(v.delete_group(&mut e, g)),
            ErrorCode::InvalidInput,
            "delete {g:?}"
        );
        assert_eq!(
            code(v.trash_group(&mut e, g)),
            ErrorCode::InvalidInput,
            "trashGroup {g:?}"
        );
        assert!(e.is_empty(), "events for {g:?}");
    }
    assert_eq!(code(v.create_group(&mut ev(), "")), ErrorCode::InvalidInput);
    assert_eq!(tree(t.path()), before);
}

#[test]
fn confinement_rejects_bad_paths_and_names() {
    let t = Temp::new();
    let mut v = open(&t);
    for p in [
        "../x.md",
        "a/../b.md",
        "/x.md",
        "C:\\x.md",
        "a\\b.md",
        "",
        "a//b.md",
    ] {
        assert_eq!(
            code(v.read_foreign(p)),
            ErrorCode::InvalidInput,
            "readForeign {p:?}"
        );
        assert_eq!(code(v.resolve(p)), ErrorCode::InvalidInput, "resolve {p:?}");
    }
    for n in [
        "../labels.json",
        "Labels.json",
        ".postapad/labels.json",
        "other.json",
        "",
    ] {
        assert_eq!(
            code(v.read_vault_file(n)),
            ErrorCode::InvalidInput,
            "vault file {n:?}"
        );
        assert_eq!(
            code(v.write_vault_file(&mut ev(), n, "{}", None)),
            ErrorCode::InvalidInput
        );
    }
}

#[test]
fn percent_encoded_names_are_literal_and_stay_inside() {
    let t = Temp::new();
    let mut v = open(&t);
    let s = v.create(&mut ev(), &note(1, "N", "x"), "%2e%2e").unwrap();
    assert_eq!(s.group, "%2e%2e");
    assert!(t.path().join("%2e%2e").is_dir());
    assert!(!t.path().parent().unwrap().join("N.md").exists());
}

#[test]
fn case_and_normalization_variants_clash_with_the_folder() {
    let t = Temp::new();
    let mut v = open(&t);
    v.create(&mut ev(), &note(1, "A", "x"), "Work").unwrap();
    let e = v
        .create(&mut ev(), &note(2, "B", "x"), "work/sub")
        .unwrap_err();
    assert_eq!(e.code.as_str(), "already-exists");
    let nfc = "caf\u{e9}";
    let nfd = "cafe\u{301}";
    v.create(&mut ev(), &note(3, "C", "x"), nfc).unwrap();
    let e = v.create(&mut ev(), &note(4, "D", "x"), nfd).unwrap_err();
    assert_eq!(e.code.as_str(), "already-exists");
    let e = v.create_group(&mut ev(), "WORK").unwrap_err();
    assert_eq!(e.code.as_str(), "already-exists");
    v.create_group(&mut ev(), "Work").unwrap();
    let dirs: Vec<String> = fs::read_dir(t.path())
        .unwrap()
        .flatten()
        .filter(|e| e.file_type().unwrap().is_dir())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| !n.starts_with('.'))
        .collect();
    assert_eq!(dirs.len(), 2, "{dirs:?}");
}

#[cfg(unix)]
fn make_dir_link(target: &Path, link: &Path) -> bool {
    std::os::unix::fs::symlink(target, link).is_ok()
}

#[cfg(windows)]
fn make_dir_link(target: &Path, link: &Path) -> bool {
    // A junction needs no privilege; try it first, then a symbolic link.
    let out = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .output();
    if out.is_ok_and(|o| o.status.success()) {
        return true;
    }
    std::os::windows::fs::symlink_dir(target, link).is_ok()
}

#[test]
fn a_link_inside_the_vault_is_never_followed() {
    let t = Temp::new();
    let outside = Temp::new();
    fs::write(outside.path().join("secret.md"), note(9, "Secret", "s")).unwrap();
    let mut v = open(&t);
    v.create(&mut ev(), &note(1, "N", "x"), "").unwrap();
    if !make_dir_link(outside.path(), &t.path().join("linked")) {
        eprintln!("skipped: cannot create a directory link here");
        return;
    }
    v.reconcile(&mut ev(), ReconcileScope::Full).unwrap();
    assert!(
        v.list(ListScope::Notes)
            .unwrap()
            .iter()
            .all(|n| n.id != id(9)),
        "scan followed the link"
    );
    let before_outside = tree(outside.path());
    let mut e = ev();
    assert_eq!(
        code(v.create(&mut e, &note(2, "Into link", "x"), "linked")),
        ErrorCode::InvalidInput
    );
    assert_eq!(
        code(v.create(&mut e, &note(3, "Deep", "x"), "linked/sub")),
        ErrorCode::InvalidInput
    );
    assert_eq!(
        code(v.move_note(&mut e, &id(1), "linked", None)),
        ErrorCode::InvalidInput
    );
    assert_eq!(
        code(v.create_group(&mut e, "linked/x")),
        ErrorCode::InvalidInput
    );
    assert_eq!(
        code(v.read_foreign("linked/secret.md")),
        ErrorCode::NotFound
    );
    assert_eq!(tree(outside.path()), before_outside);
}

#[test]
fn a_linked_postapad_folder_is_refused_at_open() {
    let t = Temp::new();
    let outside = Temp::new();
    if !make_dir_link(outside.path(), &t.path().join(".postapad")) {
        eprintln!("skipped: cannot create a directory link here");
        return;
    }
    assert_eq!(
        FolderVault::open(t.path(), OpenOptions::default()).err(),
        Some(OpenError::NotAvailable)
    );
    assert!(fs::read_dir(outside.path()).unwrap().next().is_none());
}

// ---- open, lock ----

#[test]
fn open_creates_vault_json_and_locks() {
    let t = Temp::new();
    let v = open(&t);
    let json: serde_json::Value =
        serde_json::from_slice(&fs::read(t.path().join(".postapad/vault.json")).unwrap()).unwrap();
    assert_eq!(json["postapadVault"], 1);
    assert_eq!(json["fileNaming"], "title");
    assert_eq!(v.info().id, json["id"].as_str().unwrap());
    assert_eq!(
        FolderVault::open(t.path(), OpenOptions::default()).err(),
        Some(OpenError::Locked)
    );
    drop(v);
    let v2 = open(&t);
    assert_eq!(v2.info().id, json["id"].as_str().unwrap());
}

#[test]
fn open_errors() {
    let t = Temp::new();
    let missing = t.path().join("nope");
    assert_eq!(
        FolderVault::open(&missing, OpenOptions::default()).err(),
        Some(OpenError::NotAvailable)
    );
    assert!(
        FolderVault::open(
            &missing,
            OpenOptions {
                create: true,
                ..OpenOptions::default()
            }
        )
        .is_ok()
    );
    assert_eq!(
        FolderVault::open(Path::new("relative/dir"), OpenOptions::default()).err(),
        Some(OpenError::NotAvailable)
    );
}

#[test]
fn a_newer_vault_opens_read_only() {
    let t = Temp::new();
    fs::create_dir_all(t.path().join(".postapad")).unwrap();
    fs::write(
        t.path().join(".postapad/vault.json"),
        r#"{"postapadVault":2,"id":"01JFD3Q8ZK7W2N5V9XGMRT4B6C"}"#,
    )
    .unwrap();
    let mut v = open(&t);
    assert!(v.info().read_only);
    assert_eq!(
        code(v.create(&mut ev(), &note(1, "N", "x"), "")),
        ErrorCode::ReadOnly
    );
}

// ---- notes: create, read, write ----

#[test]
fn create_read_and_events() {
    let t = Temp::new();
    let mut v = open(&t);
    let mut e = Events::new(7);
    let s = v
        .create(&mut e, &note(1, "Shopping ideas", "milk"), "home/kitchen")
        .unwrap();
    assert_eq!(s.id, id(1));
    assert_eq!(s.path, "home/kitchen/Shopping ideas.md");
    assert_eq!(s.title.as_deref(), Some("Shopping ideas"));
    assert_eq!(s.frontmatter, "valid");
    assert_eq!(s.rev.len(), 32);
    let events = e.drain();
    assert_eq!(events.len(), 3);
    assert!(events.iter().all(|(c, _)| *c == 7));
    assert!(
        matches!(&events[0].1, WireEvent::Group { change: GroupChange::Created, path, .. } if path == "home")
    );
    assert!(matches!(&events[1].1, WireEvent::Group { path, .. } if path == "home/kitchen"));
    assert!(matches!(
        &events[2].1,
        WireEvent::Note {
            change: NoteChange::Created,
            ..
        }
    ));
    let r = v.read(&id(1).to_lowercase()).unwrap();
    assert_eq!(r.text, note(1, "Shopping ideas", "milk"));
    assert_eq!(r.summary, s);
    assert_eq!(
        code(v.create(&mut ev(), &note(1, "Again", "x"), "")),
        ErrorCode::AlreadyExists
    );
    assert_eq!(
        code(v.create(&mut ev(), "no frontmatter", "")),
        ErrorCode::InvalidInput
    );
    assert_eq!(code(v.read(&id(99))), ErrorCode::NotFound);
    assert_eq!(code(v.read("nonsense")), ErrorCode::InvalidInput);
}

#[test]
fn korean_names_and_collisions() {
    let t = Temp::new();
    let mut v = open(&t);
    let a = v
        .create(&mut ev(), &note(1, "회의록 정리", "내용"), "업무/회의")
        .unwrap();
    assert_eq!(a.path, "업무/회의/회의록 정리.md");
    assert!(t.path().join("업무/회의/회의록 정리.md").is_file());
    let b = v
        .create(&mut ev(), &note(2, "회의록 정리", "다른 내용"), "업무/회의")
        .unwrap();
    assert_eq!(b.path, "업무/회의/회의록 정리 (2).md");
    let c = v
        .create(&mut ev(), &note(3, "회의록 정리", "x"), "업무/회의")
        .unwrap();
    assert_eq!(c.path, "업무/회의/회의록 정리 (3).md");
    let r = v.create(&mut ev(), &note(4, "con", "x"), "").unwrap();
    assert_eq!(r.path, "con_.md");
}

#[test]
fn bytes_are_preserved_exactly() {
    let t = Temp::new();
    let mut v = open(&t);
    let text = format!(
        "\u{feff}---\r\nid: {}\r\ntitle: CRLF 노트\r\n---\r\n본문\r\n줄\u{0}널 😀\r\n마지막 줄 없음",
        id(1)
    );
    let s = v.create(&mut ev(), &text, "").unwrap();
    let path = t.path().join(&s.path);
    assert_eq!(fs::read(&path).unwrap(), text.as_bytes());
    assert_eq!(v.read(&id(1)).unwrap().text, text);
    let text2 = text.replace("마지막", "끝");
    let s2 = v.write(&mut ev(), &id(1), &text2, &s.rev).unwrap();
    assert_eq!(fs::read(&path).unwrap(), text2.as_bytes());
    assert_ne!(s2.rev, s.rev);
    let big = format!("{}{}", note(2, "Big", ""), "한글 😀 line\n".repeat(80_000));
    assert!(big.len() > 1024 * 1024);
    let b = v.create(&mut ev(), &big, "").unwrap();
    assert_eq!(v.read(&id(2)).unwrap().text, big);
    assert_eq!(b.size as usize, big.len());
}

#[test]
fn format_corpus_files_round_trip_through_the_vault() {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/format");
    let t = Temp::new();
    let mut expected = BTreeMap::new();
    for item in fs::read_dir(&dir).unwrap().flatten() {
        let p = item.path();
        if p.extension().is_some_and(|e| e == "md") {
            let bytes = fs::read(&p).unwrap();
            fs::write(t.path().join(p.file_name().unwrap()), &bytes).unwrap();
            expected.insert(p.file_name().unwrap().to_string_lossy().into_owned(), bytes);
        }
    }
    let mut v = open(&t);
    let notes = v.list(ListScope::Notes).unwrap();
    assert!(!notes.is_empty());
    for n in notes {
        let rec = v.read(&n.id).unwrap();
        let on_disk = &expected[n.path.as_str()];
        if n.read_only == Some("invalid-utf8") {
            continue;
        }
        assert_eq!(rec.text.as_bytes(), on_disk.as_slice(), "{}", n.path);
        let again = v.write(&mut ev(), &n.id, &rec.text, &n.rev).unwrap();
        assert_eq!(again.rev, n.rev, "{}", n.path);
        assert_eq!(
            &fs::read(t.path().join(&n.path)).unwrap(),
            on_disk,
            "{}",
            n.path
        );
    }
    // Nothing was renamed or removed; foreign files are untouched.
    for (name, bytes) in &expected {
        assert_eq!(&fs::read(t.path().join(name)).unwrap(), bytes, "{name}");
    }
}

#[test]
fn write_conflicts_noop_and_title_rename() {
    let t = Temp::new();
    let mut v = open(&t);
    let s = v
        .create(&mut ev(), &note(1, "First title", "a"), "")
        .unwrap();
    let mut e = ev();
    let same = v
        .write(&mut e, &id(1), &note(1, "First title", "a"), &s.rev)
        .unwrap();
    assert_eq!(same.rev, s.rev);
    assert!(e.is_empty(), "no event for a no-op write");
    let s2 = v
        .write(&mut e, &id(1), &note(1, "First title", "b"), &s.rev)
        .unwrap();
    assert_eq!(e.as_slice().len(), 1);
    let err = v
        .write(&mut ev(), &id(1), &note(1, "First title", "c"), &s.rev)
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict);
    assert_eq!(err.current_rev, Some(Some(s2.rev.clone())));
    // A changed title renames the file; the rev does not depend on the name.
    let s3 = v
        .write(&mut ev(), &id(1), &note(1, "Second title", "b"), &s2.rev)
        .unwrap();
    assert!(t.path().join("Second title.md").is_file());
    assert!(!t.path().join("First title.md").exists());
    assert_eq!(v.read(&id(1)).unwrap().summary.path, "Second title.md");
    assert_eq!(s3.title.as_deref(), Some("Second title"));
    // Content is never validated: the id may vanish and the note keeps its id for this run.
    let s4 = v.write(&mut ev(), &id(1), "just text", &s3.rev).unwrap();
    assert_eq!(s4.id, id(1));
    assert_eq!(s4.text_id, None);
}

#[test]
fn invalid_utf8_notes_are_read_only() {
    let t = Temp::new();
    let mut bytes = format!("---\nid: {}\n---\nbad ", id(1)).into_bytes();
    bytes.extend([0xff, 0xfe, b'\n']);
    fs::write(t.path().join("bad.md"), &bytes).unwrap();
    let mut v = open(&t);
    let r = v.read(&id(1)).unwrap();
    assert_eq!(r.summary.read_only, Some("invalid-utf8"));
    assert_eq!(r.summary.size as usize, bytes.len());
    assert_eq!(
        code(v.write(&mut ev(), &id(1), "x", &r.summary.rev)),
        ErrorCode::ReadOnly
    );
    assert_eq!(fs::read(t.path().join("bad.md")).unwrap(), bytes);
}

// ---- atomic save, external change, crash leftovers ----

#[test]
fn atomic_save_leaves_no_temp_files() {
    let t = Temp::new();
    let mut v = open(&t);
    let s = v.create(&mut ev(), &note(1, "N", "a"), "").unwrap();
    for i in 0..5 {
        let cur = v.read(&id(1)).unwrap().summary.rev;
        v.write(&mut ev(), &id(1), &note(1, "N", &format!("v{i}")), &cur)
            .unwrap();
    }
    let _ = s;
    let tmp = t.path().join(".postapad/tmp");
    assert!(!tmp.exists() || fs::read_dir(tmp).unwrap().next().is_none());
}

#[test]
fn external_change_is_detected_and_kept() {
    let t = Temp::new();
    let mut v = open(&t);
    let s = v.create(&mut ev(), &note(1, "N", "mine"), "").unwrap();
    let external = note(1, "N", "theirs, edited elsewhere");
    fs::write(t.path().join("N.md"), &external).unwrap();
    let mut e = ev();
    let err = v
        .write(&mut e, &id(1), &note(1, "N", "my edit"), &s.rev)
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict);
    let current = err.current_rev.clone().unwrap().unwrap();
    assert_ne!(current, s.rev);
    assert_eq!(
        fs::read(t.path().join("N.md")).unwrap(),
        external.as_bytes(),
        "external bytes kept"
    );
    let events = e.drain();
    assert!(events.iter().any(|(c, ev)| *c == 0
        && matches!(ev, WireEvent::Note { change: NoteChange::Updated, rev: Some(r), .. } if *r == current)));
    // Writing on top of the new rev works.
    v.write(&mut ev(), &id(1), &note(1, "N", "merged"), &current)
        .unwrap();
}

#[test]
fn write_after_external_delete_fails_and_never_recreates_the_file() {
    let t = Temp::new();
    let mut v = open(&t);
    let s = v.create(&mut ev(), &note(1, "N", "mine"), "").unwrap();
    fs::remove_file(t.path().join("N.md")).unwrap();
    let r = v.write(&mut ev(), &id(1), &note(1, "N", "my edit"), &s.rev);
    assert!(matches!(code(r), ErrorCode::NotFound | ErrorCode::Conflict));
    assert!(
        !t.path().join("N.md").exists(),
        "the deleted file stays deleted"
    );
    assert!(!t.path().join("N.md").exists());
}

#[cfg(windows)]
#[test]
fn write_while_a_delete_is_pending_never_recreates_the_file() {
    use std::os::windows::fs::OpenOptionsExt;
    let t = Temp::new();
    let mut v = open(&t);
    let s = v.create(&mut ev(), &note(1, "N", "mine"), "").unwrap();
    let file = t.path().join("N.md");
    // Another program still has the file open when it is deleted: the name stays until the handle closes.
    let held = fs::OpenOptions::new()
        .read(true)
        .share_mode(7)
        .open(&file)
        .unwrap();
    fs::remove_file(&file).unwrap();
    let closer = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(300));
        drop(held);
    });
    let r = v.write(&mut ev(), &id(1), &note(1, "N", "my edit"), &s.rev);
    closer.join().unwrap();
    assert!(r.is_err(), "the write must fail");
    assert!(!t.path().join("N.md").exists());
}

#[test]
fn replace_atomic_refuses_when_the_target_changed() {
    let t = Temp::new();
    let target = t.path().join("f.md");
    fs::write(&target, b"old").unwrap();
    let r = replace_atomic(t.path(), &target, b"new", Some(sha256(b"something else")));
    assert!(matches!(r, Err(ReplaceError::Changed)));
    assert_eq!(fs::read(&target).unwrap(), b"old");
    let leftovers = fs::read_dir(t.path().join(".postapad/tmp"))
        .unwrap()
        .count();
    assert_eq!(leftovers, 0);
    assert!(replace_atomic(t.path(), &target, b"new", Some(sha256(b"old"))).is_ok());
    assert_eq!(fs::read(&target).unwrap(), b"new");
}

#[test]
fn a_crash_between_the_steps_leaves_old_bytes_and_recovers_the_leftover() {
    for point in [failpoint::At::AfterTemp, failpoint::At::BeforeRename] {
        let t = Temp::new();
        let old = note(1, "N", "old");
        let mut v = open(&t);
        let s = v.create(&mut ev(), &old, "").unwrap();
        failpoint::ARMED.with(|c| c.set(Some(point)));
        let r = v.write(&mut ev(), &id(1), &note(1, "N", "new"), &s.rev);
        assert!(r.is_err());
        assert_eq!(
            fs::read(t.path().join("N.md")).unwrap(),
            old.as_bytes(),
            "{point:?}"
        );
        let left: Vec<_> = fs::read_dir(t.path().join(".postapad/tmp"))
            .unwrap()
            .flatten()
            .collect();
        assert_eq!(left.len(), 1, "{point:?}");
        let left_bytes = fs::read(left[0].path()).unwrap();
        assert_eq!(left_bytes, note(1, "N", "new").as_bytes());
        drop(v);
        // Restart: the leftover is moved, never deleted.
        let mut v2 = open(&t);
        assert_eq!(
            fs::read_dir(t.path().join(".postapad/tmp"))
                .unwrap()
                .count(),
            0
        );
        let recovered: Vec<PathBuf> = fs::read_dir(t.path().join(".postapad/recovered"))
            .unwrap()
            .flatten()
            .flat_map(|d| {
                fs::read_dir(d.path())
                    .unwrap()
                    .flatten()
                    .map(|f| f.path())
                    .collect::<Vec<_>>()
            })
            .collect();
        assert_eq!(recovered.len(), 1);
        assert_eq!(fs::read(&recovered[0]).unwrap(), left_bytes);
        let rep = v2
            .snapshot()
            .verify(&CancelFlag::new(), &mut |_, _| {})
            .unwrap();
        assert!(rep.problems.iter().any(|p| p.kind == "recovered-file"));
        // The note is still writable.
        let cur = v2.read(&id(1)).unwrap().summary.rev;
        v2.write(&mut ev(), &id(1), &note(1, "N", "new"), &cur)
            .unwrap();
        assert_eq!(
            fs::read(t.path().join("N.md")).unwrap(),
            note(1, "N", "new").as_bytes()
        );
    }
}

#[test]
fn a_crash_while_creating_leaves_no_partial_note() {
    let t = Temp::new();
    let mut v = open(&t);
    failpoint::ARMED.with(|c| c.set(Some(failpoint::At::AfterTemp)));
    assert!(v.create(&mut ev(), &note(1, "N", "x"), "").is_err());
    assert!(!t.path().join("N.md").exists());
    assert!(v.list(ListScope::Notes).unwrap().is_empty());
}

// ---- trash, restore, purge ----

#[test]
fn trash_restore_purge() {
    let t = Temp::new();
    let mut v = open(&t);
    let s = v
        .create(&mut ev(), &note(1, "Gone soon", "x"), "work/a")
        .unwrap();
    let other = v.create(&mut ev(), &note(2, "Other", "x"), "").unwrap();
    fs::create_dir_all(t.path().join("attachments").join(id(1))).unwrap();
    fs::write(
        t.path().join("attachments").join(id(1)).join("a.png"),
        b"png1",
    )
    .unwrap();
    fs::create_dir_all(t.path().join("attachments").join(id(2))).unwrap();
    fs::write(
        t.path().join("attachments").join(id(2)).join("b.png"),
        b"png2",
    )
    .unwrap();
    assert_eq!(
        code(v.purge(&mut ev(), &id(1), None)),
        ErrorCode::NotTrashed
    );
    assert_eq!(
        code(v.restore(&mut ev(), &id(1), None)),
        ErrorCode::NotTrashed
    );

    let mut e = ev();
    let tr = v.trash(&mut e, &id(1), Some(&s.rev)).unwrap();
    assert_ne!(tr.rev, s.rev);
    assert!(tr.trashed_at.is_some());
    assert!(!t.path().join("work/a/Gone soon.md").exists());
    assert!(
        t.path()
            .join(format!(".postapad/trash/notes/{}/Gone soon.md", id(1)))
            .is_file()
    );
    let meta: serde_json::Value = serde_json::from_slice(
        &fs::read(
            t.path()
                .join(format!(".postapad/trash/notes/{}/trash.json", id(1))),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(meta["group"], "work/a");
    assert_eq!(meta["fileName"], "Gone soon.md");
    assert_eq!(v.list(ListScope::Trash).unwrap().len(), 1);
    assert_eq!(v.list(ListScope::Notes).unwrap().len(), 1);
    assert_eq!(v.read(&id(1)).unwrap().text, note(1, "Gone soon", "x"));
    assert_eq!(
        code(v.write(&mut ev(), &id(1), "x", &tr.rev)),
        ErrorCode::Trashed
    );
    assert_eq!(code(v.trash(&mut ev(), &id(1), None)), ErrorCode::Trashed);

    // Survives a restart.
    drop(v);
    let mut v = open(&t);
    assert_eq!(v.list(ListScope::Trash).unwrap()[0].rev, tr.rev);

    // Restore re-creates the deleted group.
    fs::remove_dir_all(t.path().join("work")).unwrap();
    let mut e = ev();
    let back = v.restore(&mut e, &id(1), None).unwrap();
    assert_eq!(back.group, "work/a");
    assert_eq!(back.rev, s.rev, "same state as before the trash");
    assert!(t.path().join("work/a/Gone soon.md").is_file());
    assert!(
        !t.path()
            .join(format!(".postapad/trash/notes/{}", id(1)))
            .exists()
    );
    assert!(e.as_slice().iter().any(|(_, ev)| matches!(
        ev,
        WireEvent::Group {
            change: GroupChange::Created,
            ..
        }
    )));

    // Purge removes exactly that note's data.
    v.trash(&mut ev(), &id(1), None).unwrap();
    v.purge(&mut ev(), &id(1), None).unwrap();
    assert!(!t.path().join("attachments").join(id(1)).exists());
    assert!(
        t.path()
            .join("attachments")
            .join(id(2))
            .join("b.png")
            .is_file()
    );
    assert!(t.path().join("Other.md").is_file());
    assert_eq!(code(v.read(&id(1))), ErrorCode::NotFound);
    assert_eq!(v.read(&id(2)).unwrap().summary.rev, other.rev);
}

#[test]
fn move_changes_group_and_rev_and_keeps_the_text() {
    let t = Temp::new();
    let mut v = open(&t);
    let s = v.create(&mut ev(), &note(1, "N", "x"), "a").unwrap();
    let m = v.move_note(&mut ev(), &id(1), "b/c", Some(&s.rev)).unwrap();
    assert_eq!(m.group, "b/c");
    assert_ne!(m.rev, s.rev);
    assert!(t.path().join("b/c/N.md").is_file());
    assert!(t.path().join("a").is_dir(), "the old folder stays");
    assert_eq!(v.read(&id(1)).unwrap().text, note(1, "N", "x"));
    let mut e = ev();
    let same = v.move_note(&mut e, &id(1), "B/C", None).unwrap();
    assert_eq!(same.rev, m.rev);
    assert!(e.is_empty());
    assert_eq!(
        v.move_note(&mut ev(), &id(1), "", Some(&s.rev))
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
}

// ---- groups ----

#[test]
fn groups_create_rename_delete() {
    let t = Temp::new();
    let mut v = open(&t);
    let n = v.create(&mut ev(), &note(1, "N", "x"), "a/b").unwrap();
    v.create_group(&mut ev(), "empty/deep").unwrap();
    assert_eq!(
        v.list_groups().unwrap(),
        vec!["a", "a/b", "empty", "empty/deep"]
    );
    assert_eq!(code(v.delete_group(&mut ev(), "a")), ErrorCode::NotEmpty);
    assert_eq!(
        code(v.delete_group(&mut ev(), "missing")),
        ErrorCode::NotFound
    );
    let mut e = ev();
    v.rename_group(&mut e, "a", "x/a2").unwrap();
    let events: Vec<WireEvent> = e.drain().into_iter().map(|(_, e)| e).collect();
    assert!(
        matches!(&events[0], WireEvent::Group { change: GroupChange::Created, path, .. } if path == "x")
    );
    assert!(events.iter().any(
        |e| matches!(e, WireEvent::Group { change: GroupChange::Renamed, path, from }
        if path == "x/a2" && from.as_deref() == Some("a"))
    ));
    assert!(events.iter().any(|e| matches!(
        e,
        WireEvent::Note {
            change: NoteChange::Moved,
            ..
        }
    )));
    let moved = v.read(&id(1)).unwrap().summary;
    assert_eq!(moved.group, "x/a2/b");
    assert_ne!(moved.rev, n.rev);
    assert!(t.path().join("x/a2/b/N.md").is_file());
    assert_eq!(
        code(v.rename_group(&mut ev(), "x", "x/a2/inside")),
        ErrorCode::InvalidInput
    );
    assert_eq!(
        code(v.rename_group(&mut ev(), "x", "empty")),
        ErrorCode::AlreadyExists
    );
    assert_eq!(
        code(v.rename_group(&mut ev(), "nope", "y")),
        ErrorCode::NotFound
    );
    v.rename_group(&mut ev(), "empty", "Empty").unwrap();
    assert!(v.list_groups().unwrap().contains(&"Empty".to_string()));
    v.delete_group(&mut ev(), "Empty/deep").unwrap();
    v.delete_group(&mut ev(), "Empty").unwrap();
    assert!(!t.path().join("Empty").exists());
}

#[test]
fn trash_group_keeps_folders_that_hold_other_files() {
    let t = Temp::new();
    let mut v = open(&t);
    v.create(&mut ev(), &note(1, "One", "x"), "g/keep").unwrap();
    v.create(&mut ev(), &note(2, "Two", "x"), "g/gone").unwrap();
    v.create(&mut ev(), &note(3, "Top", "x"), "g").unwrap();
    v.create(&mut ev(), &note(4, "Outside", "x"), "h").unwrap();
    fs::write(t.path().join("g/keep/readme.txt"), b"keep me").unwrap();
    fs::write(t.path().join("g/loose.md"), b"no frontmatter, foreign").unwrap();
    v.reconcile(&mut ev(), ReconcileScope::Full).unwrap();
    let mut e = ev();
    let r = v.trash_group(&mut e, "g").unwrap();
    assert_eq!(r.notes.len(), 3);
    assert!(r.trashed_at.is_some());
    assert_eq!(r.groups, vec!["g/gone"]);
    assert!(t.path().join("g/keep/readme.txt").is_file());
    assert!(t.path().join("g/loose.md").is_file());
    assert!(!t.path().join("g/gone").exists());
    assert!(t.path().join("h/Outside.md").is_file());
    let evs: Vec<WireEvent> = e.drain().into_iter().map(|(_, e)| e).collect();
    let deleted: Vec<&WireEvent> = evs
        .iter()
        .filter(|e| {
            matches!(
                e,
                WireEvent::Group {
                    change: GroupChange::Deleted,
                    ..
                }
            )
        })
        .collect();
    assert_eq!(deleted.len(), 1);
    assert_eq!(v.list(ListScope::Trash).unwrap().len(), 3);
    // Calling again finishes (nothing left to trash).
    let again = v.trash_group(&mut ev(), "g").unwrap();
    assert!(again.notes.is_empty());
    assert_eq!(again.trashed_at, None);
    // Restore brings a note back into its re-created folder.
    let back = v.restore(&mut ev(), &id(2), None).unwrap();
    assert_eq!(back.group, "g/gone");
    assert!(t.path().join("g/gone/Two.md").is_file());
}

#[test]
fn trash_group_removes_empty_folders_and_empty_group() {
    let t = Temp::new();
    let mut v = open(&t);
    v.create_group(&mut ev(), "p/q/r").unwrap();
    let r = v.trash_group(&mut ev(), "p").unwrap();
    assert_eq!(r.groups, vec!["p/q/r", "p/q", "p"]);
    assert_eq!(r.trashed_at, None);
    assert!(!t.path().join("p").exists());
}

// ---- foreign files, duplicates ----

#[test]
fn foreign_files_are_listed_read_and_adopted_without_being_touched() {
    let t = Temp::new();
    let files: Vec<(&str, Vec<u8>)> = vec![
        ("plain.md", b"# Just a file\r\nno frontmatter\r\n".to_vec()),
        ("noid.md", b"---\ntitle: x\n---\nbody\n".to_vec()),
        ("badid.md", b"---\nid: nope\n---\nbody\n".to_vec()),
        ("badfm.md", b"---\nid: [unclosed\n---\n".to_vec()),
        ("sub/한글.md", "한글 파일".as_bytes().to_vec()),
    ];
    fs::create_dir_all(t.path().join("sub")).unwrap();
    for (n, b) in &files {
        fs::write(t.path().join(n), b).unwrap();
    }
    let big = vec![b'a'; 17 * 1024 * 1024];
    fs::write(t.path().join("big.md"), &big).unwrap();
    fs::write(t.path().join("not-markdown.txt"), b"x").unwrap();
    let mut v = open(&t);
    let f = v.list_foreign(&CancelFlag::new()).unwrap();
    let reason = |p: &str| f.iter().find(|x| x.path == p).map(|x| x.reason);
    assert_eq!(reason("plain.md"), Some(ForeignReason::NoFrontmatter));
    assert_eq!(reason("noid.md"), Some(ForeignReason::NoId));
    assert_eq!(reason("badid.md"), Some(ForeignReason::InvalidId));
    assert_eq!(reason("badfm.md"), Some(ForeignReason::InvalidFrontmatter));
    assert_eq!(reason("sub/한글.md"), Some(ForeignReason::NoFrontmatter));
    assert_eq!(reason("big.md"), Some(ForeignReason::TooLarge));
    assert!(reason("not-markdown.txt").is_none());
    assert!(v.list(ListScope::Notes).unwrap().is_empty());
    let rec = v.read_foreign("plain.md").unwrap();
    assert_eq!(rec.text.as_bytes(), files[0].1.as_slice());
    assert_eq!(code(v.read_foreign("missing.md")), ErrorCode::NotFound);
    let cancelled = CancelFlag::new();
    cancelled.cancel();
    assert_eq!(code(v.list_foreign(&cancelled)), ErrorCode::Cancelled);

    // Adopt: new text with a fresh id, expectedRev checked, the file keeps its name and folder.
    let adopted_text = format!(
        "---\nid: {}\n---\n# Just a file\r\nno frontmatter\r\n",
        id(5)
    );
    assert_eq!(
        code(v.adopt_foreign(&mut ev(), "plain.md", &adopted_text, &"0".repeat(32))),
        ErrorCode::Conflict
    );
    assert_eq!(
        code(v.adopt_foreign(&mut ev(), "plain.md", "no id", &rec.rev)),
        ErrorCode::InvalidInput
    );
    let mut e = ev();
    let s = v
        .adopt_foreign(&mut e, "plain.md", &adopted_text, &rec.rev)
        .unwrap();
    assert_eq!(s.path, "plain.md");
    assert_eq!(
        fs::read(t.path().join("plain.md")).unwrap(),
        adopted_text.as_bytes()
    );
    assert!(
        e.as_slice()
            .iter()
            .any(|(_, ev)| matches!(ev, WireEvent::Foreign { .. }))
    );
    assert!(
        v.list_foreign(&CancelFlag::new())
            .unwrap()
            .iter()
            .all(|x| x.path != "plain.md")
    );
    // Everything else is byte-identical.
    for (n, b) in files.iter().skip(1) {
        assert_eq!(&fs::read(t.path().join(n)).unwrap(), b, "{n}");
    }
}

#[test]
fn duplicate_ids_keep_one_note_and_never_rewrite_the_others() {
    let t = Temp::new();
    let text = note(1, "Dup", "x");
    fs::create_dir_all(t.path().join("b")).unwrap();
    fs::write(t.path().join("a.md"), &text).unwrap();
    fs::write(t.path().join("b/a (conflicted copy).md"), &text).unwrap();
    let mut v = open(&t);
    let notes = v.list(ListScope::Notes).unwrap();
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].path, "a.md");
    let f = v.list_foreign(&CancelFlag::new()).unwrap();
    assert_eq!(f.len(), 1);
    assert_eq!(f[0].reason, ForeignReason::DuplicateId);
    assert_eq!(f[0].path, "b/a (conflicted copy).md");
    assert_eq!(f[0].text_id.as_deref(), Some(id(1).as_str()));
    // Adopt the copy with a new id.
    let rec = v.read_foreign(&f[0].path).unwrap();
    let new_text = text.replace(&id(1), &id(2));
    let s = v
        .adopt_foreign(&mut ev(), &f[0].path, &new_text, &rec.rev)
        .unwrap();
    assert_eq!(s.id, id(2));
    assert_eq!(v.list(ListScope::Notes).unwrap().len(), 2);
}

// ---- external events, vault files ----

#[test]
fn reconcile_reports_external_changes_and_no_echo_for_own_writes() {
    let t = Temp::new();
    let mut v = open(&t);
    let s = v.create(&mut ev(), &note(1, "N", "x"), "g").unwrap();
    v.write(&mut ev(), &id(1), &note(1, "N", "y"), &s.rev)
        .unwrap();
    v.move_note(&mut ev(), &id(1), "h", None).unwrap();
    let mut e = ev();
    v.reconcile(&mut e, ReconcileScope::Full).unwrap();
    assert!(
        e.is_empty(),
        "own writes produce no echo: {:?}",
        e.as_slice()
    );

    fs::write(t.path().join("h/N.md"), note(1, "N", "edited")).unwrap();
    fs::write(t.path().join("new.md"), note(2, "New", "z")).unwrap();
    fs::create_dir(t.path().join("fresh")).unwrap();
    let mut e = ev();
    v.reconcile(&mut e, ReconcileScope::Full).unwrap();
    let evs = e.drain();
    assert!(evs.iter().all(|(c, _)| *c == 0));
    assert!(evs.iter().any(|(_, e)| matches!(e, WireEvent::Note { change: NoteChange::Updated, id: i, .. } if *i == id(1))));
    assert!(evs.iter().any(|(_, e)| matches!(e, WireEvent::Note { change: NoteChange::Created, id: i, .. } if *i == id(2))));
    assert!(evs.iter().any(|(_, e)| matches!(e, WireEvent::Group { change: GroupChange::Created, path, .. } if path == "fresh")));

    fs::remove_file(t.path().join("new.md")).unwrap();
    let mut e = ev();
    v.reconcile(&mut e, ReconcileScope::Full).unwrap();
    assert!(e.as_slice().iter().any(|(_, e)| matches!(
        e,
        WireEvent::Note {
            change: NoteChange::Purged,
            rev: None,
            ..
        }
    )));
}

#[test]
fn vault_files_use_expected_rev_semantics() {
    let t = Temp::new();
    let mut v = open(&t);
    assert_eq!(code(v.read_vault_file("labels.json")), ErrorCode::NotFound);
    assert_eq!(
        code(v.write_vault_file(&mut ev(), "labels.json", "{}", Some(&"0".repeat(32)))),
        ErrorCode::Conflict
    );
    let mut e = ev();
    let r = v
        .write_vault_file(&mut e, "labels.json", "{\"v\":1}", None)
        .unwrap();
    assert_eq!(e.as_slice().len(), 1);
    assert_eq!(
        fs::read(t.path().join(".postapad/labels.json")).unwrap(),
        b"{\"v\":1}"
    );
    let c = v
        .write_vault_file(&mut ev(), "labels.json", "x", None)
        .unwrap_err();
    assert_eq!(c.code, ErrorCode::Conflict);
    assert_eq!(c.current_rev, Some(Some(r.rev.clone())));
    let mut e = ev();
    let same = v
        .write_vault_file(&mut e, "labels.json", "{\"v\":1}", Some(&r.rev))
        .unwrap();
    assert_eq!(same.rev, r.rev);
    assert!(e.is_empty());
    let r2 = v
        .write_vault_file(&mut ev(), "labels.json", "not json at all", Some(&r.rev))
        .unwrap();
    assert_ne!(r2.rev, r.rev);
    assert_eq!(
        v.read_vault_file("labels.json").unwrap().text,
        "not json at all"
    );
}

#[test]
fn skill_vault_files_list_write_and_trash() {
    let t = Temp::new();
    let mut v = open(&t);
    assert!(v.list_vault_files("skills").unwrap().is_empty());
    let names: serde_json::Value =
        serde_json::from_str(include_str!("../../../fixtures/vault-file-names.json")).unwrap();
    for bad in names["invalid"].as_array().unwrap() {
        let bad = bad.as_str().unwrap();
        assert_eq!(
            code(v.read_vault_file(bad)),
            ErrorCode::InvalidInput,
            "{bad:?}"
        );
    }
    for good in names["valid"].as_array().unwrap() {
        // Valid names are accepted (a missing file, not a bad name).
        assert_eq!(
            code(v.read_vault_file(good.as_str().unwrap())),
            ErrorCode::NotFound
        );
    }
    assert_eq!(code(v.list_vault_files("labels")), ErrorCode::InvalidInput);
    // Bytes are kept exactly (CRLF, no final newline, Korean).
    let text = "---\r\npostapad-skill: 1\r\n---\r\n한글";
    let b = v
        .write_vault_file(&mut ev(), "skills/b-skill.md", "b", None)
        .unwrap();
    let a = v
        .write_vault_file(&mut ev(), "skills/a-skill.md", text, None)
        .unwrap();
    assert_eq!(
        fs::read(t.path().join(".postapad/skills/a-skill.md")).unwrap(),
        text.as_bytes()
    );
    let listed: Vec<_> = v
        .list_vault_files("skills")
        .unwrap()
        .into_iter()
        .map(|r| (r.name, r.text))
        .collect();
    assert_eq!(
        listed,
        vec![
            ("skills/a-skill.md".to_string(), text.to_string()),
            ("skills/b-skill.md".to_string(), "b".to_string())
        ]
    );
    assert_eq!(
        code(v.trash_vault_file(&mut ev(), "skills/a-skill.md", &b.rev)),
        ErrorCode::Conflict
    );
    assert_eq!(
        code(v.trash_vault_file(&mut ev(), "labels.json", &a.rev)),
        ErrorCode::InvalidInput
    );
    let mut e = ev();
    v.trash_vault_file(&mut e, "skills/a-skill.md", &a.rev)
        .unwrap();
    assert_eq!(e.as_slice().len(), 1);
    assert_eq!(
        code(v.read_vault_file("skills/a-skill.md")),
        ErrorCode::NotFound
    );
    assert_eq!(v.list_vault_files("skills").unwrap().len(), 1);
    // Moved, not deleted.
    let removed = fs::read_dir(t.path().join(".postapad/removed"))
        .unwrap()
        .count();
    assert_eq!(removed, 1);
    // The removed file is listed, with its text and the time it was moved.
    let gone = v.list_vault_files("skills-removed").unwrap();
    assert_eq!(gone.len(), 1);
    assert_eq!(gone[0].name, "skills/a-skill.md");
    assert_eq!(gone[0].text, text);
}

#[test]
fn create_many_commits_each_item_and_reports_progress() {
    let t = Temp::new();
    let mut v = open(&t);
    let items = vec![
        CreateItem {
            text: note(1, "A", "x"),
            group: String::new(),
        },
        CreateItem {
            text: "no id".to_string(),
            group: String::new(),
        },
        CreateItem {
            text: note(1, "Repeat", "x"),
            group: String::new(),
        },
        CreateItem {
            text: note(2, "B", "x"),
            group: "g".to_string(),
        },
    ];
    let mut marks = Vec::new();
    let mut e = ev();
    let out = v
        .create_many(&mut e, &items, 2, &mut |h, total, _| marks.push((h, total)))
        .unwrap();
    assert!(out[0].is_ok());
    assert_eq!(out[1].as_ref().unwrap_err().code, ErrorCode::InvalidInput);
    assert_eq!(out[2].as_ref().unwrap_err().code, ErrorCode::AlreadyExists);
    assert!(out[3].is_ok());
    assert_eq!(marks, vec![(2, 4), (4, 4)]);
}

#[test]
fn locate_and_resolve() {
    let t = Temp::new();
    let mut v = open(&t);
    v.create(&mut ev(), &note(1, "N", "x"), "g").unwrap();
    assert_eq!(v.locate(&id(1)).unwrap(), ("g/N.md".to_string(), false));
    assert_eq!(v.resolve("g/N.md").unwrap(), Some(id(1)));
    assert_eq!(v.resolve("G/n.md").unwrap(), Some(id(1)));
    assert_eq!(v.resolve("g/other.md").unwrap(), None);
    v.trash(&mut ev(), &id(1), None).unwrap();
    assert!(v.locate(&id(1)).unwrap().1);
}

// ---- property test: nothing is removed implicitly ----

struct Lcg(u64);
impl Lcg {
    fn next(&mut self, n: usize) -> usize {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        ((self.0 >> 33) as usize) % n
    }
}

#[test]
fn random_operations_never_remove_data() {
    for seed in 1..=6u64 {
        let t = Temp::new();
        let mut v = open(&t);
        let mut rng = Lcg(seed);
        let groups = ["", "a", "a/b", "c", "한글/하위", "A"];
        // Files the vault must never touch.
        fs::create_dir_all(t.path().join("a/b")).unwrap();
        fs::write(t.path().join("a/b/other.txt"), b"other").unwrap();
        fs::write(t.path().join("a/loose.md"), b"loose foreign").unwrap();
        fs::write(t.path().join("c.bin"), [0u8, 1, 2]).unwrap();
        v.reconcile(&mut ev(), ReconcileScope::Full).unwrap();
        let mut ids: Vec<u32> = Vec::new();
        let mut texts: BTreeMap<u32, String> = BTreeMap::new();
        let mut purged: Vec<u32> = Vec::new();
        let mut next_id = 1u32;
        for _step in 0..120 {
            let mut e = ev();
            let g = groups[rng.next(groups.len())];
            match rng.next(9) {
                0 | 1 => {
                    let text = note(next_id, &format!("Title {}", rng.next(4)), "body");
                    if v.create(&mut e, &text, g).is_ok() {
                        ids.push(next_id);
                        texts.insert(next_id, text);
                        next_id += 1;
                    }
                }
                2 if !ids.is_empty() => {
                    let n = ids[rng.next(ids.len())];
                    if let Ok(cur) = v.read(&id(n)) {
                        let text = note(
                            n,
                            &format!("Renamed {}", rng.next(3)),
                            &format!("b{}", rng.next(100)),
                        );
                        if v.write(&mut e, &id(n), &text, &cur.summary.rev).is_ok() {
                            texts.insert(n, text);
                        }
                    }
                }
                3 if !ids.is_empty() => {
                    let _ = v.move_note(&mut e, &id(ids[rng.next(ids.len())]), g, None);
                }
                4 if !ids.is_empty() => {
                    let _ = v.trash(&mut e, &id(ids[rng.next(ids.len())]), None);
                }
                5 if !ids.is_empty() => {
                    let _ = v.restore(&mut e, &id(ids[rng.next(ids.len())]), None);
                }
                6 if !ids.is_empty() => {
                    let n = ids[rng.next(ids.len())];
                    if v.purge(&mut e, &id(n), None).is_ok() {
                        purged.push(n);
                        ids.retain(|x| *x != n);
                    }
                }
                7 if !g.is_empty() => {
                    let _ = v.trash_group(&mut e, g);
                }
                8 if !g.is_empty() => match rng.next(3) {
                    0 => {
                        let _ = v.create_group(&mut e, g);
                    }
                    1 => {
                        let _ = v.delete_group(&mut e, g);
                    }
                    _ => {
                        let _ = v.rename_group(&mut e, g, groups[rng.next(groups.len())]);
                    }
                },
                _ => {}
            }
            // Invariants after every step.
            // Folders may be renamed with their other files inside; the files themselves stay.
            let files = tree(t.path());
            for (what, bytes) in [
                ("other", b"other".as_slice()),
                ("loose", b"loose foreign"),
                ("bin", &[0u8, 1, 2]),
            ] {
                assert!(
                    files.values().any(|b| b.as_slice() == bytes),
                    "seed {seed}: {what} file lost"
                );
            }
            for (n, text) in &texts {
                if purged.contains(n) {
                    continue;
                }
                let found = files.values().any(|b| b.as_slice() == text.as_bytes());
                assert!(found, "seed {seed}: note {n} lost its file");
            }
        }
    }
}

// ---- persisted scan index ----

fn index_path(t: &Temp) -> PathBuf {
    crate::scan_index::index_path(&cache_of(t.path()), t.path())
}

/// Waits for the background index write.
fn wait_for_index(t: &Temp) -> Vec<u8> {
    for _ in 0..200 {
        if let Ok(b) = fs::read(index_path(t)) {
            return b;
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    panic!("the scan index was not written");
}

fn set_mtime(path: &Path, age_secs: u64) {
    let f = fs::OpenOptions::new().write(true).open(path).unwrap();
    f.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(age_secs))
        .unwrap();
}

fn old_note(t: &Temp, n: u32, body: &str) {
    let p = t.path().join(format!("n{n}.md"));
    fs::write(&p, note(n, &format!("T{n}"), body)).unwrap();
    set_mtime(&p, 3600);
}

fn listing(v: &mut FolderVault) -> Vec<(String, String, String)> {
    let mut l: Vec<_> = v
        .list(ListScope::Notes)
        .unwrap()
        .into_iter()
        .map(|s| (s.id, s.rev, s.title.unwrap_or_default()))
        .collect();
    l.sort();
    l
}

#[test]
fn scan_index_is_written_and_gives_the_same_listing() {
    let t = Temp::new();
    for n in 1..=5 {
        old_note(&t, n, "body");
    }
    let mut v = open(&t);
    let fresh = listing(&mut v);
    let bytes = wait_for_index(&t);
    drop(v);
    assert!(bytes.starts_with(b"{\"check\""), "header line first");
    let mut v = open(&t);
    assert_eq!(listing(&mut v), fresh);
    // The reused entries came from the index: they decode with the same facts.
    let loaded = crate::scan_index::decode(&bytes).unwrap();
    assert_eq!(loaded.len(), 5);
}

#[test]
fn a_missing_or_broken_scan_index_changes_nothing() {
    let t = Temp::new();
    for n in 1..=4 {
        old_note(&t, n, "body");
    }
    let mut v = open(&t);
    let fresh = listing(&mut v);
    // Dropping the vault waits for its background index write to finish.
    drop(v);
    let good = fs::read(index_path(&t)).unwrap();
    let broken: Vec<Vec<u8>> = vec![
        Vec::new(),
        b"not json".to_vec(),
        good[..good.len() / 2].to_vec(),
        {
            let mut b = good.clone();
            let i = b.len() - 20;
            b[i] ^= 0x01;
            b
        },
        String::from_utf8_lossy(&good)
            .replacen("\"version\":1", "\"version\":99", 1)
            .into_bytes(),
    ];
    for b in broken {
        fs::write(index_path(&t), &b).unwrap();
        let mut v = open(&t);
        assert_eq!(listing(&mut v), fresh);
        drop(v);
    }
    fs::remove_file(index_path(&t)).unwrap();
    let mut v = open(&t);
    assert_eq!(listing(&mut v), fresh);
}

#[test]
fn a_stale_scan_index_never_hides_an_external_edit() {
    let t = Temp::new();
    old_note(&t, 1, "aaaa");
    old_note(&t, 2, "bbbb");
    let mut v = open(&t);
    let before = listing(&mut v);
    wait_for_index(&t);
    drop(v);
    // Same size, newer modification time.
    let p = t.path().join("n1.md");
    fs::write(&p, note(1, "T1", "zzzz")).unwrap();
    set_mtime(&p, 1800);
    let mut v = open(&t);
    let after = listing(&mut v);
    assert_ne!(after, before);
    assert_eq!(v.read(&id(1)).unwrap().text, note(1, "T1", "zzzz"));
    assert_eq!(v.read(&id(2)).unwrap().text, note(2, "T2", "bbbb"));
}

#[test]
fn an_edit_within_two_seconds_of_the_index_write_is_not_trusted() {
    let t = Temp::new();
    // A note whose timestamp is "now" is inside the unreliable window when the index is written.
    fs::write(t.path().join("n1.md"), note(1, "T1", "aaaa")).unwrap();
    let p = t.path().join("n1.md");
    let mtime = fs::metadata(&p).unwrap().modified().unwrap();
    let mut v = open(&t);
    wait_for_index(&t);
    drop(v);
    // Same size and the very same timestamp: only the window rule can catch this.
    fs::write(&p, note(1, "T1", "zzzz")).unwrap();
    fs::OpenOptions::new()
        .write(true)
        .open(&p)
        .unwrap()
        .set_modified(mtime)
        .unwrap();
    v = open(&t);
    assert_eq!(v.read(&id(1)).unwrap().text, note(1, "T1", "zzzz"));
}

#[test]
fn files_added_and_removed_while_closed_are_seen_with_an_index() {
    let t = Temp::new();
    old_note(&t, 1, "a");
    old_note(&t, 2, "b");
    let mut v = open(&t);
    wait_for_index(&t);
    drop(v);
    fs::remove_file(t.path().join("n2.md")).unwrap();
    old_note(&t, 3, "c");
    v = open(&t);
    let ids: Vec<String> = listing(&mut v).into_iter().map(|x| x.0).collect();
    assert_eq!(ids, vec![id(1), id(3)]);
}

#[test]
fn open_reports_progress_with_a_known_total() {
    let t = Temp::new();
    for n in 1..=700 {
        old_note(&t, n, "body");
    }
    let mut calls: Vec<(u64, u64)> = Vec::new();
    let v = FolderVault::open_with_progress(t.path(), OpenOptions::default(), &mut |d, n| {
        calls.push((d, n));
    })
    .unwrap();
    drop(v);
    assert!(calls.len() >= 2);
    assert!(calls.iter().all(|c| c.1 == 700), "total is constant");
    assert!(calls.windows(2).all(|w| w[0].0 <= w[1].0));
    assert_eq!(*calls.last().unwrap(), (700, 700));
}

/// Rewrites `path` with `text` (same length) and puts the old modification time back.
fn edit_keeping_mtime(path: &Path, text: &str) {
    let before = fs::metadata(path).unwrap();
    assert_eq!(before.len(), text.len() as u64);
    fs::write(path, text).unwrap();
    fs::OpenOptions::new()
        .write(true)
        .open(path)
        .unwrap()
        .set_modified(before.modified().unwrap())
        .unwrap();
}

#[test]
fn a_stale_index_entry_does_not_block_saving_after_a_reopen() {
    let t = Temp::new();
    old_note(&t, 1, "aaaa");
    let mut v = open(&t);
    wait_for_index(&t);
    drop(v);
    // The documented blind spot: same size, same timestamp, other content.
    edit_keeping_mtime(&t.path().join("n1.md"), &note(1, "T1", "zzzz"));
    v = open(&t);
    let rec = v.read(&id(1)).unwrap();
    assert_eq!(rec.text, note(1, "T1", "zzzz"));
    let saved = v
        .write(&mut ev(), &id(1), &note(1, "T1", "yyyy"), &rec.summary.rev)
        .expect("a save with the revision that was read must succeed");
    assert_eq!(
        fs::read_to_string(t.path().join("n1.md")).unwrap(),
        note(1, "T1", "yyyy")
    );
    v.write(&mut ev(), &id(1), &note(1, "T1", "xxxx"), &saved.rev)
        .unwrap();
}

#[test]
fn a_stale_entry_in_a_running_vault_heals_after_one_conflict() {
    let t = Temp::new();
    old_note(&t, 1, "aaaa");
    let mut v = open(&t);
    let s = listing(&mut v)[0].clone();
    edit_keeping_mtime(&t.path().join("n1.md"), &note(1, "T1", "zzzz"));
    let err = v
        .write(&mut ev(), &id(1), &note(1, "T1", "yyyy"), &s.1)
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict);
    let rec = v.read(&id(1)).unwrap();
    assert_eq!(rec.text, note(1, "T1", "zzzz"));
    v.write(&mut ev(), &id(1), &note(1, "T1", "yyyy"), &rec.summary.rev)
        .unwrap();
}

#[test]
fn the_index_lives_outside_the_vault() {
    let t = Temp::new();
    old_note(&t, 1, "a");
    // A leftover from an earlier version, and a killed index write.
    fs::create_dir_all(t.path().join(".postapad")).unwrap();
    fs::write(t.path().join(".postapad").join("scan-index.json"), b"x").unwrap();
    let v = open(&t);
    wait_for_index(&t);
    drop(v);
    assert!(!t.path().join(".postapad").join("scan-index.json").exists());
    let target = index_path(&t);
    let tmp = target.with_file_name(format!(
        "{}.123.tmp",
        target.file_name().unwrap().to_string_lossy()
    ));
    fs::write(&tmp, b"half").unwrap();
    let v = open(&t);
    assert!(!tmp.exists(), "leftover temp files are removed at open");
    drop(v);
    assert!(!t.path().join(".postapad").join("recovered").exists());
    let names: Vec<_> = fs::read_dir(t.path().join(".postapad"))
        .unwrap()
        .flatten()
        .map(|i| i.file_name().to_string_lossy().into_owned())
        .collect();
    assert!(!names.iter().any(|n| n.contains("scan-index")), "{names:?}");
}

#[test]
fn an_index_from_another_parser_version_is_discarded() {
    let t = Temp::new();
    old_note(&t, 1, "a");
    let mut v = open(&t);
    let fresh = listing(&mut v);
    let good = wait_for_index(&t);
    drop(v);
    assert!(crate::scan_index::decode(&good).is_some());
    let header = String::from_utf8_lossy(&good).into_owned();
    assert!(
        header.contains(&format!(
            "\"facts\":\"parser-{}\"",
            postapad_core::format::PARSER_VERSION
        )),
        "the index names the core parser version"
    );
    let other = header.replacen("\"facts\":\"parser-", "\"facts\":\"parser-0", 1);
    assert!(crate::scan_index::decode(other.as_bytes()).is_none());
    fs::write(index_path(&t), other).unwrap();
    let mut v = open(&t);
    assert_eq!(listing(&mut v), fresh);
}

#[test]
fn a_leftover_clock_probe_is_removed_at_open_and_never_recovered() {
    let t = Temp::new();
    old_note(&t, 1, "a");
    fs::create_dir_all(t.path().join(".postapad")).unwrap();
    let probe = t.path().join(".postapad").join("clock.0123abcd.tmp");
    fs::write(&probe, b"x").unwrap();
    let mut v = open(&t);
    assert!(!probe.exists(), "a crash leftover is removed at open");
    assert!(!t.path().join(".postapad").join("recovered").exists());
    assert_eq!(listing(&mut v).len(), 1);
}

#[test]
fn a_read_only_vault_neither_probes_nor_removes_the_clock() {
    let t = Temp::new();
    fs::create_dir_all(t.path().join(".postapad")).unwrap();
    fs::write(
        t.path().join(".postapad/vault.json"),
        r#"{"postapadVault":2,"id":"01JFD3Q8ZK7W2N5V9XGMRT4B6C"}"#,
    )
    .unwrap();
    old_note(&t, 1, "a");
    let probe = t.path().join(".postapad").join("clock.0123abcd.tmp");
    fs::write(&probe, b"x").unwrap();
    let v = open(&t);
    assert!(v.info().read_only);
    assert!(probe.exists(), "a read-only vault is not written at open");
    assert!(
        v.notes.values().all(|e| e.seen == 0),
        "no clock is learned, so nothing read is persisted"
    );
}

#[test]
fn a_vault_without_an_index_does_not_probe_the_clock() {
    let t = Temp::new();
    old_note(&t, 1, "a");
    let v = FolderVault::open(t.path(), OpenOptions::default()).expect("open");
    assert!(!v.info().read_only);
    assert!(!t.path().join(".postapad").join("clock.x.tmp").exists());
    assert!(v.notes.values().all(|e| e.seen == 0));
    drop(v);
    let v = open(&t);
    assert!(
        v.notes.values().all(|e| e.seen > 0),
        "a writable indexed vault probes"
    );
}

#[test]
fn an_entry_read_inside_the_unreliable_window_of_its_own_read_is_not_persisted() {
    let t = Temp::new();
    // mtime is "now": the read happened within two seconds of it.
    fs::write(t.path().join("n1.md"), note(1, "T1", "a")).unwrap();
    old_note(&t, 2, "b");
    let v = open(&t);
    wait_for_index(&t);
    drop(v);
    let bytes = fs::read(index_path(&t)).unwrap();
    let loaded = crate::scan_index::decode(&bytes).unwrap();
    assert!(loaded.contains_key(&id(2)));
    assert!(!loaded.contains_key(&id(1)));
}

#[test]
fn slow_walk_still_reports_liveness_before_the_total_is_known() {
    use std::collections::{HashMap, HashSet};
    use std::time::Duration;
    let t = Temp::new();
    for n in 1..=20 {
        old_note(&t, n, "body");
    }
    for g in ["a", "b", "c"] {
        fs::create_dir_all(t.path().join(g)).unwrap();
    }
    let mut calls: Vec<(u64, u64)> = Vec::new();
    // The consumer is slow (as a walk over slow storage is): every report takes a few ms, and the
    // liveness interval is shorter than that, so every entry of the walk reports.
    crate::scan::scan_with_progress_beat(
        t.path(),
        &HashMap::new(),
        &HashSet::new(),
        &mut |d, n| {
            std::thread::sleep(Duration::from_millis(3));
            calls.push((d, n));
        },
        Duration::ZERO,
        false,
    )
    .unwrap();
    let first_count = calls
        .iter()
        .position(|c| c.1 > 0)
        .expect("a counted report");
    assert!(
        first_count >= 3,
        "liveness frames come before the counts: {first_count}"
    );
    assert!(calls[..first_count].iter().all(|c| *c == (0, 0)));
    assert_eq!(*calls.last().unwrap(), (20, 20));
}

#[test]
fn slow_verify_reports_periodic_progress() {
    use std::time::Duration;
    let t = Temp::new();
    for n in 1..=20 {
        old_note(&t, n, "body");
    }
    for g in ["a", "b", "c"] {
        fs::create_dir_all(t.path().join(g)).unwrap();
    }
    let snap = crate::folder::FolderSnapshot {
        root: t.path().to_path_buf(),
    };
    let mut calls: Vec<(u64, u64)> = Vec::new();
    // A slow consumer and a zero liveness interval stand in for slow storage: every step of the
    // walk reports, before any count is known.
    let report = snap
        .verify_with_beat(
            &CancelFlag::new(),
            &mut |d, n| {
                std::thread::sleep(Duration::from_millis(3));
                calls.push((d, n));
            },
            Duration::ZERO,
        )
        .unwrap();
    assert_eq!(report.checked, 20);
    let liveness = calls.iter().filter(|c| **c == (0, 0)).count();
    assert!(liveness >= 3, "periodic liveness frames: {calls:?}");
    assert_eq!(*calls.last().unwrap(), (20, 20));
}

#[test]
fn a_fast_verify_sends_only_counted_frames() {
    let t = Temp::new();
    for n in 1..=10 {
        old_note(&t, n, "body");
    }
    let v = open(&t);
    let mut calls: Vec<(u64, u64)> = Vec::new();
    v.snapshot()
        .verify(&CancelFlag::new(), &mut |d, n| calls.push((d, n)))
        .unwrap();
    assert!(calls.iter().all(|c| c.1 > 0), "{calls:?}");
}

#[test]
fn a_fast_open_sends_no_liveness_frames() {
    let t = Temp::new();
    for n in 1..=10 {
        old_note(&t, n, "body");
    }
    let mut calls: Vec<(u64, u64)> = Vec::new();
    drop(
        FolderVault::open_with_progress(t.path(), OpenOptions::default(), &mut |d, n| {
            calls.push((d, n));
        })
        .unwrap(),
    );
    assert!(
        calls.iter().all(|c| c.1 > 0),
        "no count-less frame: {calls:?}"
    );
}

/// The facts the scan index caches for the `fixtures/format` corpus, pinned to the parser version that
/// produced them. A change of the parser or of `facts_of` that changes any of them must bump
/// `postapad_core::format::PARSER_VERSION` (so existing indexes are discarded) and then update this pin.
const FACTS_GOLDEN: (u32, &str) = (
    3,
    "13c07391233977647febf7def5d96020e5fbbe36e4898ed844165f0dd304e438",
);
/// The corpus of the pin (a fixed list: adding a fixture does not move it).
const FACTS_CORPUS: &[&str] = &[
    "basic.md",
    "bom.md",
    "code-mode-conventions.md",
    "code-mode-empty.md",
    "code-mode.md",
    "crlf.md",
    "dashes-in-body.md",
    "duplicate-keys.md",
    "empty-frontmatter.md",
    "empty.md",
    "frontmatter-only.md",
    "future-version.md",
    "invalid-calendar.md",
    "invalid-frontmatter.md",
    "invalid-values.md",
    "korean.md",
    "labels.md",
    "mixed-line-endings.md",
    "nesting-limit.md",
    "nesting-too-deep.md",
    "nfd.md",
    "no-frontmatter.md",
    "no-trailing-newline.md",
    "note-links.md",
    "surrogate-escape-lone.md",
    "surrogate-escape.md",
    "table-indented-delimiter.md",
    "thematic-break-start.md",
    "title-embed.md",
    "title-empty-blocks.md",
    "title-link-code.md",
    "title-link-target.md",
    "title-link-text.md",
    "unclosed-fence.md",
    "unknown-keys.md",
];

fn corpus_facts_hash() -> String {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/format");
    let mut all = Vec::new();
    for name in FACTS_CORPUS {
        let bytes = fs::read(dir.join(name)).unwrap();
        let f = crate::scan::facts_of(&bytes);
        all.push(serde_json::json!({
            "name": name,
            "frontmatter": f.frontmatter,
            "metadata": f.metadata,
            "textId": f.text_id,
            "readOnly": f.read_only,
            "title": f.title,
            "displayTitle": f.display_title,
            "created": f.created,
            "class": format!("{:?}", f.class),
        }));
    }
    crate::sha256::hex(&sha256(
        serde_json::Value::Array(all).to_string().as_bytes(),
    ))
}

#[test]
fn cached_facts_are_tied_to_the_parser_version() {
    let (version, pinned) = FACTS_GOLDEN;
    let now = corpus_facts_hash();
    assert_eq!(
        postapad_core::format::PARSER_VERSION,
        version,
        "PARSER_VERSION changed: pin the facts of the new parser in FACTS_GOLDEN ({now})"
    );
    assert_eq!(
        now, pinned,
        "the facts of the fixtures corpus changed: bump PARSER_VERSION (so cached scan indexes are \
         discarded), then pin the new value in FACTS_GOLDEN"
    );
}

#[test]
fn an_index_of_the_previous_or_next_parser_version_is_discarded() {
    let t = Temp::new();
    old_note(&t, 1, "a");
    let mut v = open(&t);
    let fresh = listing(&mut v);
    let good = wait_for_index(&t);
    drop(v);
    let header = String::from_utf8_lossy(&good).into_owned();
    let mine = format!(
        "\"facts\":\"parser-{}\"",
        postapad_core::format::PARSER_VERSION
    );
    assert!(header.contains(&mine));
    for other in [
        postapad_core::format::PARSER_VERSION + 1,
        postapad_core::format::PARSER_VERSION.saturating_sub(1),
    ] {
        let bumped = header.replacen(&mine, &format!("\"facts\":\"parser-{other}\""), 1);
        assert!(
            crate::scan_index::decode(bumped.as_bytes()).is_none(),
            "an index from parser {other} must not be trusted"
        );
        fs::write(index_path(&t), &bumped).unwrap();
        let mut v = open(&t);
        assert_eq!(listing(&mut v), fresh, "the files are read again");
        drop(v);
    }
}

// ---- history ledger (docs/LEDGER.md) ----

#[test]
fn ledger_records_revision_changes_and_verifies() {
    use crate::api::{RetentionPolicy, SaveReason, Vault as _};
    let t = Temp::new();
    let mut v = open(&t);
    let mut ev = Events::new(1);
    let n = v.create(&mut ev, &note(1, "A", "one\n"), "").unwrap();
    let first = v
        .save_revision(&mut ev, &n.id, SaveReason::Manual, None, &[])
        .unwrap();
    assert_eq!(v.ledger_status().unwrap(), None);

    // A new ledger: genesis, then a backfill line for the existing revision.
    let on = v.ledger_enable(None).unwrap();
    assert!(on.created);
    assert_eq!(on.appended, 2);
    let ledger_id = on.status.ledger_id.clone();
    assert!(
        t.path()
            .join(".postapad/ledger")
            .join(format!("{ledger_id}.ledger"))
            .is_file()
    );

    let w = v
        .write(&mut ev, &n.id, &note(1, "A", "two\n"), &n.rev)
        .unwrap();
    v.save_revision(&mut ev, &n.id, SaveReason::Manual, None, &[])
        .unwrap();
    let r = v
        .restore_revision(&mut ev, &n.id, &first.revision.id, &w.rev, None, &[])
        .unwrap();
    assert!(r.changed);
    // genesis, backfill, save, restore (the newest revision already held the replaced text).
    let st = v.ledger_status().unwrap().unwrap();
    assert_eq!(st.head.seq, 3);
    let report = v
        .ledger_verify(std::slice::from_ref(&st.receipt), None)
        .unwrap();
    assert!(report.ok, "{}", report.to_json());

    // Retention removes revisions: one prune line each, and the history still verifies.
    let cur = v.read(&n.id).unwrap().summary.rev;
    v.write(&mut ev, &n.id, &note(1, "A", "three\n"), &cur)
        .unwrap();
    let policy = RetentionPolicy {
        keep_all_days: 0,
        daily_days: 0,
        cap: 1,
    };
    let saved = v
        .save_revision(&mut ev, &n.id, SaveReason::Auto, Some(&policy), &[])
        .unwrap();
    assert_eq!(saved.pruned.len(), 3);
    let st = v.ledger_status().unwrap().unwrap();
    assert_eq!(st.head.seq, 7);
    assert!(v.ledger_verify(&[], None).unwrap().ok);

    // An edited revision text is found.
    let rev_file = t
        .path()
        .join(".postapad/revisions")
        .join(&n.id)
        .join(format!("{}.md", saved.revision.id));
    fs::write(&rev_file, "edited\n").unwrap();
    let report = v.ledger_verify(&[], None).unwrap();
    assert!(!report.ok);
    assert_eq!(report.problems[0].code, "content-mismatch");

    // After a reopen the device continues its ledger; a purge is recorded and covers the note.
    drop(v);
    let mut v = open(&t);
    let again = v.ledger_enable(Some(&ledger_id)).unwrap();
    assert!(!again.created);
    assert_eq!(again.appended, 0);
    assert_eq!(again.status.head, st.head);
    v.trash(&mut ev, &n.id, None).unwrap();
    v.purge(&mut ev, &n.id, None).unwrap();
    let report = v
        .ledger_verify(std::slice::from_ref(&st.receipt), None)
        .unwrap();
    assert!(report.ok, "{}", report.to_json());
    assert_eq!(report.ledgers[0].report.head.as_ref().unwrap().seq, 8);

    // Turned off, nothing more is appended; the file stays.
    v.ledger_disable().unwrap();
    let n2 = v.create(&mut ev, &note(2, "B", "b\n"), "").unwrap();
    v.save_revision(&mut ev, &n2.id, SaveReason::Manual, None, &[])
        .unwrap();
    let report = v.ledger_verify(&[], None).unwrap();
    assert_eq!(report.problems[0].code, "revision-not-recorded");
    // Turned on again: backfill records it.
    v.ledger_enable(Some(&ledger_id)).unwrap();
    assert_eq!(v.ledger_backfill().unwrap().appended, 1);
    assert!(v.ledger_verify(&[], None).unwrap().ok);
}

#[test]
fn turning_the_ledger_off_and_on_again_continues_it() {
    use crate::api::{SaveReason, Vault as _};
    let t = Temp::new();
    let mut v = open(&t);
    let mut ev = Events::new(1);
    let n = v.create(&mut ev, &note(1, "A", "one\n"), "").unwrap();
    assert_eq!(v.ledger_read(None).unwrap_err().code, ErrorCode::NotFound);

    let on = v.ledger_enable(None).unwrap();
    assert!(on.status.enabled);
    let id = on.status.ledger_id.clone();
    // On again without an id: nothing changes.
    let same = v.ledger_enable(None).unwrap();
    assert!(!same.created);
    assert_eq!(same.status, on.status);

    // Off: the status still names the ledger and its head; reading works.
    v.ledger_disable().unwrap();
    let off = v.ledger_status().unwrap().unwrap();
    assert!(!off.enabled);
    assert_eq!(off.ledger_id, id);
    assert_eq!(off.head, on.status.head);
    assert_eq!(off.receipt, on.status.receipt);
    let stored = v.ledger_read(None).unwrap();
    assert_eq!(stored.ledger_id, id);
    let path = t
        .path()
        .join(".postapad/ledger")
        .join(format!("{id}.ledger"));
    assert_eq!(stored.bytes, fs::read(&path).unwrap());
    assert_eq!(v.ledger_read(Some(&id)).unwrap(), stored);
    assert_eq!(
        v.ledger_read(Some("not-an-id")).unwrap_err().code,
        ErrorCode::InvalidInput
    );

    // A revision while off is caught up when the same ledger is turned on again.
    v.save_revision(&mut ev, &n.id, SaveReason::Manual, None, &[])
        .unwrap();
    assert_eq!(v.ledger_read(None).unwrap(), stored);
    let again = v.ledger_enable(None).unwrap();
    assert!(!again.created);
    assert_eq!(again.status.ledger_id, id);
    assert_eq!(v.ledger_backfill().unwrap().appended, 1);
    assert!(v.ledger_verify(&[], None).unwrap().ok);
    let ledgers: Vec<_> = fs::read_dir(t.path().join(".postapad/ledger"))
        .unwrap()
        .collect();
    assert_eq!(ledgers.len(), 1, "one ledger, never a second one");
    // The new lines follow the old ones: nothing before them was rewritten.
    let after = fs::read(&path).unwrap();
    assert!(after.starts_with(&stored.bytes));

    // A new session knows no ledger until the client names it.
    drop(v);
    let mut v = open(&t);
    assert_eq!(v.ledger_status().unwrap(), None);
    assert_eq!(v.ledger_read(Some(&id)).unwrap().bytes, after);
}

#[test]
fn a_damaged_ledger_fails_the_revision_change() {
    use crate::api::{SaveReason, Vault as _};
    let t = Temp::new();
    let mut v = open(&t);
    let mut ev = Events::new(1);
    let n = v.create(&mut ev, &note(1, "A", "one\n"), "").unwrap();
    let id = v.ledger_enable(None).unwrap().status.ledger_id;
    let path = t
        .path()
        .join(".postapad/ledger")
        .join(format!("{id}.ledger"));
    let mut bytes = fs::read(&path).unwrap();
    // A whole line that is not a ledger line is damage, not a torn write.
    bytes.extend_from_slice(b"PL1 1 damaged\n");
    fs::write(&path, &bytes).unwrap();
    let err = v
        .save_revision(&mut ev, &n.id, SaveReason::Manual, None, &[])
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Unavailable);
    assert!(v.list_revisions(&n.id).unwrap().revisions.is_empty());
}

#[test]
fn a_torn_last_line_is_cut_back_and_later_saves_work() {
    use crate::api::{SaveReason, Vault as _};
    let t = Temp::new();
    let mut v = open(&t);
    let mut ev = Events::new(1);
    let n = v.create(&mut ev, &note(1, "A", "one\n"), "").unwrap();
    let id = v.ledger_enable(None).unwrap().status.ledger_id;
    let path = t
        .path()
        .join(".postapad/ledger")
        .join(format!("{id}.ledger"));
    let good = fs::read(&path).unwrap();
    // A crash in the middle of an append leaves a piece of a line without its LF.
    let mut torn = good.clone();
    torn.extend_from_slice(b"PL1 1 1767225660000 save 01JFQ1AAAAAAAAAAAA");
    fs::write(&path, &torn).unwrap();
    assert!(
        !v.ledger_verify(&[], None).unwrap().ok,
        "verify still sees the damage"
    );

    // Opening the ledger for appending cuts the torn piece back to the last line end.
    drop(v);
    let mut v = open(&t);
    v.ledger_enable(Some(&id)).unwrap();
    assert_eq!(fs::read(&path).unwrap(), good);
    v.save_revision(&mut ev, &n.id, SaveReason::Manual, None, &[])
        .unwrap();
    let report = v.ledger_verify(&[], None).unwrap();
    assert!(report.ok, "{}", report.to_json());

    // A torn genesis line leaves nothing to continue: that stays damage.
    drop(v);
    fs::write(&path, b"PL1 0 17672256000").unwrap();
    let mut v = open(&t);
    assert_eq!(
        v.ledger_enable(Some(&id)).unwrap_err().code,
        ErrorCode::Unavailable
    );
}
