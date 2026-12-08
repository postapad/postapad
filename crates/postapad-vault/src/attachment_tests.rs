//! Attachment and revision tests on real temporary folders.

use std::fs;
use std::path::{Path, PathBuf};

use crate::api::{
    AuthorKind, BlobChange, ErrorCode, Events, MAX_REVISION_AUTHORS, RetentionPolicy,
    RevisionAuthor, RevisionChange, SaveReason, Vault, WireEvent,
};
use crate::folder::{FolderVault, OpenOptions};
use crate::fsops::{failpoint, token};
use crate::revisions::{RetentionItem, plan_retention};

struct Temp(PathBuf);

impl Temp {
    fn new() -> Temp {
        let p = std::env::temp_dir().join(format!("postapad-vault-att-{}", token()));
        fs::create_dir_all(&p).unwrap();
        Temp(fs::canonicalize(&p).unwrap())
    }
    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

const ID: &str = "01JFD3Q8ZK7W2N5V9XGMRT0001";

fn text(body: &str) -> String {
    format!("---\nid: {ID}\ntitle: N\n---\n{body}")
}

fn setup() -> (Temp, FolderVault, String) {
    let t = Temp::new();
    let mut v = FolderVault::open(t.path(), OpenOptions::default()).unwrap();
    let s = v.create(&mut ev(), &text("one"), "").unwrap();
    (t, v, s.rev)
}

fn ev() -> Events {
    Events::new(1)
}

fn files_below(dir: &Path, out: &mut Vec<(PathBuf, Vec<u8>)>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for item in rd.flatten() {
        let p = item.path();
        if p.is_dir() {
            files_below(&p, out);
        } else if item.file_name() != "lock" {
            out.push((p.clone(), fs::read(&p).unwrap()));
        }
    }
}

fn code<T>(r: crate::api::VResult<T>) -> ErrorCode {
    r.err().expect("expected an error").code
}

#[test]
fn capabilities_are_on() {
    let (_t, v, _) = setup();
    assert!(v.info().capabilities.blobs && v.info().capabilities.revisions);
}

#[test]
fn list_all_blobs_covers_every_note_including_trashed_ones() {
    let (_t, mut v, _) = setup();
    v.put_blob(&mut ev(), ID, "a.txt", b"x", "text/plain")
        .unwrap();
    v.put_blob(&mut ev(), ID, "b.txt", b"y", "").unwrap();
    v.trash_blob(&mut ev(), ID, "b.txt").unwrap();
    let live: Vec<_> = v.list_all_blobs(false).unwrap();
    assert_eq!(live.len(), 1);
    assert_eq!((live[0].0.as_str(), live[0].1.name.as_str()), (ID, "a.txt"));
    let all = v.list_all_blobs(true).unwrap();
    assert_eq!(all.len(), 2);
    assert!(all.iter().all(|(n, _)| n == ID));
}

#[test]
fn blobs_round_trip_with_korean_names_and_events() {
    let (t, mut v, _) = setup();
    let mut e = ev();
    let info = v
        .put_blob(&mut e, ID, "사진 첫번째.png", &[1, 2, 3], "image/png")
        .unwrap();
    assert_eq!(info.name, "사진 첫번째.png");
    assert_eq!(info.size, 3);
    assert_eq!(info.media_type, "image/png");
    assert_eq!(info.trashed_at, None);
    assert_eq!(
        fs::read(
            t.path()
                .join("attachments")
                .join(ID)
                .join("사진 첫번째.png")
        )
        .unwrap(),
        [1, 2, 3]
    );
    assert!(matches!(
        e.as_slice(),
        [(1, WireEvent::Blob { change: BlobChange::Put, name, .. })] if name == "사진 첫번째.png"
    ));
    v.put_blob(&mut ev(), ID, "가.txt", b"x", "text/plain")
        .unwrap();
    v.put_blob(&mut ev(), ID, "a.txt", b"y", "").unwrap();
    let names: Vec<String> = v
        .list_blobs(ID, false)
        .unwrap()
        .into_iter()
        .map(|b| b.name)
        .collect();
    assert_eq!(names, ["a.txt", "가.txt", "사진 첫번째.png"]);
    assert_eq!(v.get_blob(ID, "사진 첫번째.png").unwrap(), [1, 2, 3]);
    // Replacing keeps one entry and updates the bytes.
    v.put_blob(&mut ev(), ID, "a.txt", b"zz", "text/plain")
        .unwrap();
    assert_eq!(v.get_blob(ID, "a.txt").unwrap(), b"zz");
    assert_eq!(v.list_blobs(ID, false).unwrap().len(), 3);
    // The metadata is what the protocol documents.
    let meta = fs::read_to_string(t.path().join(format!(".postapad/blobs/{ID}.json"))).unwrap();
    assert!(meta.contains("\"v\":1") && meta.contains("image/png"));
    // The listing survives a reopen.
    drop(v);
    let mut v2 = FolderVault::open(t.path(), OpenOptions::default()).unwrap();
    let again = v2.list_blobs(ID, false).unwrap();
    assert_eq!(again.len(), 3);
    assert_eq!(
        again.iter().find(|b| b.name == "a.txt").unwrap().media_type,
        "text/plain"
    );
}

#[test]
fn blob_names_that_differ_only_in_case_or_normalization_collide() {
    let (_t, mut v, _) = setup();
    v.put_blob(&mut ev(), ID, "Photo.png", b"a", "").unwrap();
    assert_eq!(
        code(v.put_blob(&mut ev(), ID, "photo.PNG", b"b", "")),
        ErrorCode::AlreadyExists
    );
    let nfc = "\u{d55c}\u{ae00}.png";
    let nfd = "\u{1112}\u{1161}\u{11ab}\u{1100}\u{1173}\u{11af}.png";
    v.put_blob(&mut ev(), ID, nfc, b"a", "").unwrap();
    assert_eq!(
        code(v.put_blob(&mut ev(), ID, nfd, b"b", "")),
        ErrorCode::AlreadyExists
    );
    assert_eq!(
        code(v.put_blob(&mut ev(), ID, "../x", b"", "")),
        ErrorCode::InvalidInput
    );
    assert_eq!(
        code(v.put_blob(&mut ev(), ID, ".hidden", b"", "")),
        ErrorCode::InvalidInput
    );
    assert_eq!(code(v.get_blob(ID, "PHOTO.png")), ErrorCode::NotFound);
}

#[test]
fn a_failed_blob_write_keeps_the_old_bytes() {
    for point in [failpoint::At::AfterTemp, failpoint::At::BeforeRename] {
        let (t, mut v, _) = setup();
        v.put_blob(&mut ev(), ID, "a.bin", b"old", "").unwrap();
        failpoint::ARMED.with(|c| c.set(Some(point)));
        assert!(v.put_blob(&mut ev(), ID, "a.bin", b"new", "").is_err());
        failpoint::ARMED.with(|c| c.set(None));
        assert_eq!(v.get_blob(ID, "a.bin").unwrap(), b"old", "{point:?}");
        // A first write that fails leaves no half file.
        failpoint::ARMED.with(|c| c.set(Some(point)));
        assert!(v.put_blob(&mut ev(), ID, "b.bin", b"new", "").is_err());
        failpoint::ARMED.with(|c| c.set(None));
        assert_eq!(code(v.get_blob(ID, "b.bin")), ErrorCode::NotFound);
        assert!(!t.path().join("attachments").join(ID).join("b.bin").exists());
    }
}

#[test]
fn trash_and_restore_keep_the_bytes_and_are_idempotent() {
    let (t, mut v, _) = setup();
    v.put_blob(&mut ev(), ID, "a.txt", b"keep", "text/plain")
        .unwrap();
    let mut e = ev();
    let info = v.trash_blob(&mut e, ID, "a.txt").unwrap();
    assert!(info.trashed_at.is_some());
    assert_eq!(info.media_type, "text/plain");
    assert!(matches!(
        e.as_slice(),
        [(
            _,
            WireEvent::Blob {
                change: BlobChange::Trashed,
                ..
            }
        )]
    ));
    assert!(!t.path().join("attachments").join(ID).join("a.txt").exists());
    assert!(
        t.path()
            .join(".postapad/trash/attachments")
            .join(ID)
            .join("a.txt")
            .exists()
    );
    assert!(v.list_blobs(ID, false).unwrap().is_empty());
    assert_eq!(v.list_blobs(ID, true).unwrap().len(), 1);
    assert_eq!(v.get_blob(ID, "a.txt").unwrap(), b"keep");
    let mut again = ev();
    v.trash_blob(&mut again, ID, "a.txt").unwrap();
    assert!(again.as_slice().is_empty());
    let back = v.restore_blob(&mut ev(), ID, "a.txt").unwrap();
    assert_eq!(back.trashed_at, None);
    assert_eq!(back.media_type, "text/plain");
    let mut none = ev();
    v.restore_blob(&mut none, ID, "a.txt").unwrap();
    assert!(none.as_slice().is_empty());
    assert_eq!(
        code(v.trash_blob(&mut ev(), ID, "missing")),
        ErrorCode::NotFound
    );
}

#[test]
fn same_name_as_a_trashed_blob_keeps_both_byte_sets() {
    let (t, mut v, _) = setup();
    v.put_blob(&mut ev(), ID, "a.txt", b"first", "").unwrap();
    v.trash_blob(&mut ev(), ID, "a.txt").unwrap();
    let info = v.put_blob(&mut ev(), ID, "a.txt", b"second", "").unwrap();
    assert_eq!(info.trashed_at, None);
    assert_eq!(v.get_blob(ID, "a.txt").unwrap(), b"second");
    let listed = v.list_blobs(ID, true).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].size, 6);
    let mut all = Vec::new();
    files_below(&t.path().join(".postapad"), &mut all);
    files_below(&t.path().join("attachments"), &mut all);
    let has = |b: &[u8]| all.iter().any(|(_, bytes)| bytes == b);
    assert!(has(b"first"), "the trashed bytes must still exist");
    assert!(has(b"second"));
    // Trashing the new copy again does not clobber anything either.
    v.trash_blob(&mut ev(), ID, "a.txt").unwrap();
    let mut after = Vec::new();
    files_below(&t.path().join(".postapad"), &mut after);
    assert!(after.iter().any(|(_, b)| b == b"first"));
    assert!(after.iter().any(|(_, b)| b == b"second"));
}

#[test]
fn blob_changes_need_a_live_note() {
    let (_t, mut v, _) = setup();
    v.put_blob(&mut ev(), ID, "a.txt", b"x", "").unwrap();
    v.trash(&mut ev(), ID, None).unwrap();
    assert_eq!(
        code(v.put_blob(&mut ev(), ID, "b.txt", b"x", "")),
        ErrorCode::Trashed
    );
    // Deleting and restoring a file works for a note in the trash too.
    v.trash_blob(&mut ev(), ID, "a.txt").unwrap();
    assert!(v.list_blobs(ID, false).unwrap().is_empty());
    v.restore_blob(&mut ev(), ID, "a.txt").unwrap();
    assert_eq!(v.get_blob(ID, "a.txt").unwrap(), b"x");
    assert_eq!(v.list_blobs(ID, false).unwrap().len(), 1);
    assert_eq!(
        code(v.put_blob(&mut ev(), "01JFD3Q8ZK7W2N5V9XGMRT0002", "a", b"", "")),
        ErrorCode::NotFound
    );
}

#[test]
fn purge_removes_the_attachments_of_the_note() {
    let (t, mut v, _) = setup();
    v.put_blob(&mut ev(), ID, "a.txt", b"x", "").unwrap();
    v.trash_blob(&mut ev(), ID, "a.txt").unwrap();
    v.put_blob(&mut ev(), ID, "b.txt", b"y", "").unwrap();
    v.trash(&mut ev(), ID, None).unwrap();
    v.purge(&mut ev(), ID, None).unwrap();
    assert!(!t.path().join("attachments").join(ID).exists());
    assert!(
        !t.path()
            .join(".postapad/trash/attachments")
            .join(ID)
            .exists()
    );
    assert!(!t.path().join(format!(".postapad/blobs/{ID}.json")).exists());
}

// ---- revisions ----

fn rev_of(v: &mut FolderVault) -> String {
    v.read(ID).unwrap().summary.rev
}

#[test]
fn revisions_save_read_list_and_skip_duplicates() {
    let (t, mut v, _) = setup();
    let mut e = ev();
    let r = v
        .save_revision(&mut e, ID, SaveReason::Auto, None, &[])
        .unwrap();
    assert!(r.created);
    assert_eq!(r.revision.id, "1");
    assert_eq!(r.revision.reason, "auto");
    assert!(matches!(
        e.as_slice(),
        [(
            _,
            WireEvent::Revision {
                change: RevisionChange::Saved,
                ..
            }
        )]
    ));
    let mut same = ev();
    let r2 = v
        .save_revision(&mut same, ID, SaveReason::Manual, None, &[])
        .unwrap();
    assert!(!r2.created);
    assert_eq!(r2.revision.id, "1");
    assert!(same.as_slice().is_empty());
    let rev = rev_of(&mut v);
    v.write(&mut ev(), ID, &text("두번째"), &rev).unwrap();
    let r3 = v
        .save_revision(&mut ev(), ID, SaveReason::Manual, None, &[])
        .unwrap();
    assert_eq!(r3.revision.id, "2");
    let h = v.list_revisions(ID).unwrap();
    assert_eq!(
        h.revisions
            .iter()
            .map(|r| r.id.as_str())
            .collect::<Vec<_>>(),
        ["2", "1"]
    );
    assert_eq!(v.read_revision(ID, "1").unwrap().text, text("one"));
    assert_eq!(v.read_revision(ID, "2").unwrap().text, text("두번째"));
    assert_eq!(code(v.read_revision(ID, "9")), ErrorCode::NotFound);
    assert_eq!(code(v.read_revision(ID, "")), ErrorCode::InvalidInput);
    assert_eq!(code(v.read_revision(ID, "a/b")), ErrorCode::NotFound);
    // On disk: texts plus the index, and it survives a reopen.
    assert!(
        t.path()
            .join(format!(".postapad/revisions/{ID}/1.md"))
            .exists()
    );
    drop(v);
    let mut v2 = FolderVault::open(t.path(), OpenOptions::default()).unwrap();
    assert_eq!(v2.list_revisions(ID).unwrap().revisions.len(), 2);
}

#[test]
fn revision_authors_are_stored_and_entries_without_them_still_read() {
    let (t, mut v, _) = setup();
    let authors = vec![
        RevisionAuthor {
            kind: AuthorKind::Device,
            device_id: Some("01JFD3Q8ZK7W2N5V9XGMRT4B6C".into()),
            name: "김민지".into(),
        },
        RevisionAuthor {
            kind: AuthorKind::External,
            device_id: None,
            name: String::new(),
        },
    ];
    // An older entry: no authors at all.
    let plain = v
        .save_revision(&mut ev(), ID, SaveReason::Auto, None, &[])
        .unwrap();
    assert!(plain.revision.authors.is_empty());
    assert!(plain.revision.to_json().get("authors").is_none());
    let rev = rev_of(&mut v);
    v.write(&mut ev(), ID, &text("two"), &rev).unwrap();
    let r = v
        .save_revision(&mut ev(), ID, SaveReason::Manual, None, &authors)
        .unwrap();
    assert_eq!(r.revision.authors, authors);
    assert_eq!(
        r.revision.to_json()["authors"],
        serde_json::json!([
            {"kind": "device", "deviceId": "01JFD3Q8ZK7W2N5V9XGMRT4B6C", "name": "김민지"},
            {"kind": "external", "deviceId": null, "name": ""}
        ])
    );
    assert_eq!(
        v.read_revision(ID, &r.revision.id).unwrap().info.authors,
        authors
    );

    // Invalid authors are refused before anything is written.
    let too_many = vec![authors[1].clone(); MAX_REVISION_AUTHORS + 1];
    let empty_id = vec![RevisionAuthor {
        kind: AuthorKind::Server,
        device_id: Some(String::new()),
        name: "s".into(),
    }];
    let rev = rev_of(&mut v);
    v.write(&mut ev(), ID, &text("three"), &rev).unwrap();
    for bad in [&too_many, &empty_id] {
        assert_eq!(
            code(v.save_revision(&mut ev(), ID, SaveReason::Auto, None, bad)),
            ErrorCode::InvalidInput
        );
    }
    let rev = rev_of(&mut v);
    assert_eq!(
        code(v.restore_revision(&mut ev(), ID, "1", &rev, None, &empty_id)),
        ErrorCode::InvalidInput
    );
    assert_eq!(v.list_revisions(ID).unwrap().revisions.len(), 2);

    // A restore records the authors on both new revisions.
    let by = &authors[..1];
    let res = v
        .restore_revision(&mut ev(), ID, "1", &rev, None, by)
        .unwrap();
    assert_eq!(res.before.unwrap().authors, by);
    assert_eq!(res.restored.unwrap().authors, by);

    // On disk: malformed author entries are skipped, never an error; the rest reads as before.
    let index = t
        .path()
        .join(format!(".postapad/revisions/{ID}/index.json"));
    let mut doc: serde_json::Value = serde_json::from_slice(&fs::read(&index).unwrap()).unwrap();
    let list = doc["revisions"].as_array_mut().unwrap();
    assert!(list.last().unwrap().get("authors").is_none());
    list[0]["authors"] = serde_json::json!([
        {"kind": "robot", "deviceId": null, "name": "x"},
        {"kind": "server", "deviceId": "s1", "name": "Hub"},
        "nope"
    ]);
    list[1]["authors"] = serde_json::json!("not a list");
    fs::write(&index, serde_json::to_vec(&doc).unwrap()).unwrap();
    drop(v);
    let mut v2 = FolderVault::open(t.path(), OpenOptions::default()).unwrap();
    let h = v2.list_revisions(ID).unwrap();
    assert_eq!(h.revisions.len(), 4);
    assert_eq!(
        h.revisions[0].authors,
        [RevisionAuthor {
            kind: AuthorKind::Server,
            device_id: Some("s1".into()),
            name: "Hub".into(),
        }]
    );
    assert!(h.revisions[1].authors.is_empty());
    assert_eq!(h.revisions[2].authors, authors);
    assert!(h.revisions[3].authors.is_empty());
}

#[test]
fn a_leftover_revision_file_keeps_its_number_reserved() {
    let (t, mut v, _) = setup();
    let dir = t.path().join(format!(".postapad/revisions/{ID}"));
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("9.md"), b"orphan").unwrap();
    let r = v
        .save_revision(&mut ev(), ID, SaveReason::Auto, None, &[])
        .unwrap();
    assert_eq!(r.revision.id, "10");
    assert_eq!(fs::read(dir.join("9.md")).unwrap(), b"orphan");
}

#[test]
fn trashed_notes_list_revisions_but_do_not_save_them() {
    let (_t, mut v, _) = setup();
    v.save_revision(&mut ev(), ID, SaveReason::Auto, None, &[])
        .unwrap();
    v.trash(&mut ev(), ID, None).unwrap();
    assert_eq!(v.list_revisions(ID).unwrap().revisions.len(), 1);
    assert_eq!(
        code(v.save_revision(&mut ev(), ID, SaveReason::Auto, None, &[])),
        ErrorCode::Trashed
    );
    v.restore(&mut ev(), ID, None).unwrap();
    assert_eq!(v.read_revision(ID, "1").unwrap().text, text("one"));
}

#[test]
fn restore_revision_snapshots_before_and_after_in_order() {
    let (_t, mut v, _) = setup();
    v.save_revision(&mut ev(), ID, SaveReason::Auto, None, &[])
        .unwrap();
    let rev = rev_of(&mut v);
    v.write(&mut ev(), ID, &text("changed"), &rev).unwrap();
    let rev = rev_of(&mut v);
    assert_eq!(
        code(v.restore_revision(&mut ev(), ID, "1", &"0".repeat(32), None, &[])),
        ErrorCode::Conflict
    );
    let mut e = ev();
    let r = v
        .restore_revision(&mut e, ID, "1", &rev, None, &[])
        .unwrap();
    assert!(r.changed);
    assert_eq!(r.before.as_ref().unwrap().reason, "before-restore");
    let restored = r.restored.as_ref().unwrap();
    assert_eq!(restored.reason, "restore");
    assert_eq!(restored.restored_from.as_deref(), Some("1"));
    assert_eq!(v.read(ID).unwrap().text, text("one"));
    let kinds: Vec<&str> = e
        .as_slice()
        .iter()
        .map(|(_, w)| match w {
            WireEvent::Revision {
                change: RevisionChange::Saved,
                ..
            } => "saved",
            WireEvent::Note { .. } => "note",
            _ => "other",
        })
        .collect();
    assert_eq!(kinds, ["saved", "note", "saved"]);
    assert_eq!(
        v.read_revision(ID, &r.before.unwrap().id).unwrap().text,
        text("changed")
    );
    // Restoring the same text again changes nothing.
    let rev = rev_of(&mut v);
    let mut none = ev();
    let again = v
        .restore_revision(&mut none, ID, "1", &rev, None, &[])
        .unwrap();
    assert!(!again.changed && none.as_slice().is_empty());
}

fn item(id: &str, at: i64, reason: &str) -> RetentionItem<'static> {
    // Leak-free enough for tests: ids are static strings.
    RetentionItem {
        id: Box::leak(id.to_string().into_boxed_str()),
        at,
        reason: Box::leak(reason.to_string().into_boxed_str()),
    }
}

const DAY: i64 = 86_400_000;
const WEEK: i64 = 7 * DAY;
const NOW: i64 = 1_796_472_000_000; // 2026-12-05T12:00:00Z
const DEFAULT: RetentionPolicy = RetentionPolicy {
    keep_all_days: 7,
    daily_days: 90,
    cap: 200,
};

fn ids(items: &[RetentionItem<'_>], plan: &[usize]) -> Vec<String> {
    plan.iter().map(|&i| items[i].id.to_string()).collect()
}

#[test]
fn retention_keeps_everything_younger_than_a_week() {
    let items: Vec<_> = (0..50)
        .map(|i| item(&format!("r{i}"), NOW - i * 3_600_000, "auto"))
        .collect();
    assert!(plan_retention(&items, NOW, &DEFAULT, &[]).is_empty());
}

#[test]
fn retention_thins_to_one_auto_per_utc_day_then_per_week() {
    let day = (NOW - 10 * DAY).div_euclid(DAY) * DAY;
    let items = vec![
        item("a", day + 1_000, "auto"),
        item("b", day + 2_000, "auto"),
        item("c", day + 3_000, "auto"),
        item("next-day", day + DAY + 5, "auto"),
        item("new", NOW, "auto"),
    ];
    assert_eq!(
        ids(&items, &plan_retention(&items, NOW, &DEFAULT, &[])),
        ["a", "b"]
    );
    let week = (NOW - 200 * DAY).div_euclid(WEEK) * WEEK;
    let items = vec![
        item("w1", week + 1, "auto"),
        item("w2", week + DAY, "auto"),
        item("w3", week + 6 * DAY, "auto"),
        item("next", week + WEEK + 1, "auto"),
        item("new", NOW, "auto"),
    ];
    assert_eq!(
        ids(&items, &plan_retention(&items, NOW, &DEFAULT, &[])),
        ["w1", "w2"]
    );
}

#[test]
fn retention_buckets_are_absolute() {
    let day = (NOW - 20 * DAY).div_euclid(DAY) * DAY;
    let items = vec![
        item("x", day + 10, "auto"),
        item("y", day + DAY + 10, "auto"),
        item("new", NOW, "auto"),
    ];
    for shift in 0..48 {
        assert!(plan_retention(&items, NOW + shift * 3_600_000, &DEFAULT, &[]).is_empty());
    }
}

#[test]
fn retention_never_thins_other_reasons_and_applies_the_cap() {
    let old = NOW - 30 * DAY;
    let items = vec![
        item("m", old + 1, "manual"),
        item("r", old + 2, "restore"),
        item("b", old + 3, "before-restore"),
        item("a1", old + 4, "auto"),
        item("a2", old + 5, "auto"),
    ];
    assert_eq!(
        ids(&items, &plan_retention(&items, NOW, &DEFAULT, &[])),
        ["a1"]
    );

    let policy = RetentionPolicy { cap: 3, ..DEFAULT };
    let items = vec![
        item("m1", NOW - 50, "manual"),
        item("a1", NOW - 40, "auto"),
        item("m2", NOW - 30, "manual"),
        item("a2", NOW - 20, "auto"),
        item("m3", NOW - 10, "manual"),
    ];
    assert_eq!(
        ids(&items, &plan_retention(&items, NOW, &policy, &[])),
        ["a1", "a2"]
    );
    let mut all = items;
    all.push(item("m4", NOW, "manual"));
    assert_eq!(
        ids(&all, &plan_retention(&all, NOW, &policy, &[])),
        ["m1", "a1", "a2"]
    );
}

#[test]
fn retention_protects_the_newest_and_the_calls_own_revisions() {
    let policy = RetentionPolicy { cap: 1, ..DEFAULT };
    let items = vec![
        item("a", NOW - 30, "auto"),
        item("b", NOW - 20, "auto"),
        item("c", NOW - 10, "auto"),
    ];
    assert_eq!(
        ids(&items, &plan_retention(&items, NOW, &policy, &["a"])),
        ["b"]
    );
    let old = NOW - 40 * DAY;
    let same_day = vec![item("p", old, "auto"), item("q", old + 1, "auto")];
    assert_eq!(
        ids(&same_day, &plan_retention(&same_day, NOW, &DEFAULT, &[])),
        ["p"]
    );
    let only = vec![item("only", old, "auto")];
    assert!(plan_retention(&only, NOW, &policy, &[]).is_empty());
    let future = vec![
        item("f1", NOW + DAY, "auto"),
        item("f2", NOW + DAY + 1, "auto"),
    ];
    assert!(plan_retention(&future, NOW, &DEFAULT, &[]).is_empty());
}

#[test]
fn saving_with_a_policy_prunes_reports_and_removes_the_files_after_the_index() {
    let (t, mut v, _) = setup();
    for body in ["a", "b", "c"] {
        let rev = rev_of(&mut v);
        v.write(&mut ev(), ID, &text(body), &rev).unwrap();
        v.save_revision(&mut ev(), ID, SaveReason::Auto, None, &[])
            .unwrap();
    }
    // Backdate the three revisions onto one UTC day long ago.
    let dir = t.path().join(format!(".postapad/revisions/{ID}"));
    let index = dir.join("index.json");
    let mut doc: serde_json::Value = serde_json::from_slice(&fs::read(&index).unwrap()).unwrap();
    let base = (crate::fsops::now_ms() - 30 * DAY).div_euclid(DAY) * DAY;
    for (n, r) in doc["revisions"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .enumerate()
    {
        r["at"] = serde_json::json!(base + 1_000 * (3 - i64::try_from(n).unwrap()));
    }
    fs::write(&index, serde_json::to_vec(&doc).unwrap()).unwrap();

    let rev = rev_of(&mut v);
    v.write(&mut ev(), ID, &text("d"), &rev).unwrap();
    let mut e = ev();
    let r = v
        .save_revision(&mut e, ID, SaveReason::Auto, Some(&DEFAULT), &[])
        .unwrap();
    assert!(r.created);
    let pruned: Vec<&str> = r.pruned.iter().map(|p| p.id.as_str()).collect();
    assert_eq!(pruned, ["1", "2"], "oldest first; the day's newest stays");
    assert!(matches!(
        e.as_slice(),
        [
            (_, WireEvent::Revision { change: RevisionChange::Saved, .. }),
            (_, WireEvent::Revision { change: RevisionChange::Pruned, revision_ids, .. }),
        ] if revision_ids == &["1".to_string(), "2".to_string()]
    ));
    assert!(!dir.join("1.md").exists() && !dir.join("2.md").exists());
    assert!(dir.join("3.md").exists() && dir.join("4.md").exists());
    let h = v.list_revisions(ID).unwrap();
    assert_eq!(
        h.revisions
            .iter()
            .map(|r| r.id.as_str())
            .collect::<Vec<_>>(),
        ["4", "3"]
    );
    assert_eq!(h.pruned.len(), 1);
    assert_eq!(h.pruned[0].count, 2);
    assert!(h.pruned[0].size > 0);
    // Without a policy nothing is ever pruned.
    let rev = rev_of(&mut v);
    v.write(&mut ev(), ID, &text("e"), &rev).unwrap();
    let none = v
        .save_revision(&mut ev(), ID, SaveReason::Auto, None, &[])
        .unwrap();
    assert!(none.pruned.is_empty());
}
