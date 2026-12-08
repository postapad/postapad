//! Revisions of a folder vault (`docs/STORAGE.md` section 7.9 and its retention rules).
//!
//! `.postapad/revisions/<ID>/index.json` = `{"v":1,"next":<seq>,"revisions":[...],"pruned":[...]}`
//! (revisions newest first, at most 50 pruning records) and one `<seq>.md` per revision holding the
//! exact bytes of the stored note. A revision's id is its decimal sequence number and is never
//! reused. Files are removed only after the index without them is on disk. An entry's `authors`
//! is optional (absent = unknown); an entry without it, or with a malformed one, still reads.

use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::PathBuf;

use serde_json::{Value, json};

use crate::api::{
    ErrorCode, Events, MAX_REVISION_AUTHORS, PruneRecord, RestoreRevisionResult, RetentionPolicy,
    Rev, RevisionAuthor, RevisionChange, RevisionHistory, RevisionInfo, RevisionRecord, SaveReason,
    SaveRevisionResult, VResult, Vault, VaultError, WireEvent,
};
use crate::confine::{ensure_dir_chain, map_io, safe_path};
use crate::folder::{FolderVault, list_dir, normalize_id, summary_of};
use crate::fsops::{POSTAPAD_DIR, ReplaceError, create_new_atomic, now_ms, replace_atomic};
use crate::ledger;
use crate::sha256::sha256;
use postapad_core::ledger::Kind;

const DAY_MS: i64 = 86_400_000;
const WEEK_MS: i64 = 7 * DAY_MS;
/// Pruning records kept per note, newest first.
const PRUNE_LOG_LIMIT: usize = 50;
const DEFAULT_CAP: u32 = 200;

// ---- retention planner (twin of `planRetention` in @postapad/core) ----

/// What the planner needs to know about a revision.
pub(crate) struct RetentionItem<'a> {
    pub id: &'a str,
    pub at: i64,
    pub reason: &'a str,
}

/// The revisions to remove under `policy` at time `now`, as indexes into `items` (oldest first).
/// `protect` ids and the newest revision are never removed. `items` are given oldest first; equal
/// times keep that order.
pub(crate) fn plan_retention(
    items: &[RetentionItem<'_>],
    now: i64,
    policy: &RetentionPolicy,
    protect: &[&str],
) -> Vec<usize> {
    let keep_all = i64::from(policy.keep_all_days);
    let daily = i64::from(policy.daily_days.max(policy.keep_all_days));
    let cap = if policy.cap < 1 {
        DEFAULT_CAP as usize
    } else {
        policy.cap as usize
    };
    let mut sorted: Vec<usize> = (0..items.len()).collect();
    sorted.sort_by_key(|&i| items[i].at);
    let newest = sorted.last().copied();
    let keep = |i: usize| Some(i) == newest || protect.contains(&items[i].id);

    let mut removed: HashSet<usize> = HashSet::new();
    let mut seen: HashSet<(bool, i64)> = HashSet::new();
    for &k in sorted.iter().rev() {
        let item = &items[k];
        if item.reason != "auto" {
            continue;
        }
        let age = now - item.at;
        if age < keep_all * DAY_MS {
            continue;
        }
        let bucket = if age < daily * DAY_MS {
            (false, item.at.div_euclid(DAY_MS))
        } else {
            (true, item.at.div_euclid(WEEK_MS))
        };
        if !seen.insert(bucket) && !keep(k) {
            removed.insert(k);
        }
    }

    let mut left = items.len() - removed.len();
    for auto_pass in [true, false] {
        for &i in &sorted {
            if left <= cap {
                break;
            }
            if removed.contains(&i) || keep(i) || (items[i].reason == "auto") != auto_pass {
                continue;
            }
            removed.insert(i);
            left -= 1;
        }
    }
    sorted.into_iter().filter(|i| removed.contains(i)).collect()
}

/// Field-by-field normalisation of a policy that came over the wire.
fn normalized(p: &RetentionPolicy) -> RetentionPolicy {
    RetentionPolicy {
        keep_all_days: p.keep_all_days,
        daily_days: p.daily_days.max(p.keep_all_days),
        cap: if p.cap < 1 { DEFAULT_CAP } else { p.cap },
    }
}

// ---- index ----

struct Index {
    next: u64,
    /// Newest first.
    revisions: Vec<RevisionInfo>,
    pruned: Vec<PruneRecord>,
    raw: Option<Vec<u8>>,
    newer: bool,
}

fn unreadable() -> VaultError {
    VaultError::new(ErrorCode::Unavailable, "The revision list is unreadable.")
        .with_detail(crate::api::Detail::Io)
}

fn parse_info(v: &Value, note_id: &str) -> Option<RevisionInfo> {
    Some(RevisionInfo {
        id: v.get("id")?.as_str()?.to_string(),
        note_id: note_id.to_string(),
        at: v.get("at")?.as_i64()?,
        note_rev: v.get("noteRev")?.as_str()?.to_string(),
        size: v.get("size")?.as_u64()?,
        reason: v.get("reason")?.as_str()?.to_string(),
        restored_from: v
            .get("restoredFrom")
            .and_then(Value::as_str)
            .map(str::to_string),
        authors: parse_authors(v.get("authors")),
    })
}

/// Stored authors, leniently: entries that are not valid authors are skipped (never an error).
fn parse_authors(v: Option<&Value>) -> Vec<RevisionAuthor> {
    let Some(Value::Array(list)) = v else {
        return Vec::new();
    };
    list.iter()
        .filter_map(RevisionAuthor::from_json)
        .take(MAX_REVISION_AUTHORS)
        .collect()
}

fn dir_of(v: &FolderVault, id: &str) -> VResult<PathBuf> {
    safe_path(&v.root, &[POSTAPAD_DIR, "revisions", id])
}

/// Highest `<seq>.md` present in the note's revision folder (0 when none).
fn highest_file(v: &FolderVault, id: &str) -> VResult<u64> {
    let items = match list_dir(&dir_of(v, id)?) {
        Ok(items) => items,
        Err(e) if e.code == ErrorCode::NotFound => return Ok(0),
        Err(e) => return Err(e),
    };
    Ok(items
        .iter()
        .filter(|i| !i.is_dir && !i.is_link)
        .filter_map(|i| i.name.strip_suffix(".md")?.parse::<u64>().ok())
        .max()
        .unwrap_or(0))
}

fn load_index(v: &FolderVault, id: &str) -> VResult<Index> {
    let path = dir_of(v, id)?.join("index.json");
    let raw = match fs::read(&path) {
        Ok(b) => Some(b),
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(map_io(&e)),
    };
    let mut idx = Index {
        next: 1,
        revisions: Vec::new(),
        pruned: Vec::new(),
        raw: raw.clone(),
        newer: false,
    };
    if let Some(bytes) = raw {
        let Ok(Value::Object(obj)) = serde_json::from_slice::<Value>(&bytes) else {
            return Err(unreadable());
        };
        idx.newer = obj.get("v").and_then(Value::as_u64).is_some_and(|n| n > 1);
        idx.next = obj.get("next").and_then(Value::as_u64).unwrap_or(1).max(1);
        if let Some(Value::Array(list)) = obj.get("revisions") {
            for item in list {
                idx.revisions
                    .push(parse_info(item, id).ok_or_else(unreadable)?);
            }
        }
        if let Some(Value::Array(list)) = obj.get("pruned") {
            for p in list {
                idx.pruned.push(PruneRecord {
                    at: p.get("at").and_then(Value::as_i64).ok_or_else(unreadable)?,
                    count: p
                        .get("count")
                        .and_then(Value::as_u64)
                        .ok_or_else(unreadable)?,
                    size: p
                        .get("size")
                        .and_then(Value::as_u64)
                        .ok_or_else(unreadable)?,
                });
            }
        }
    }
    // A `<seq>.md` the index does not list (a crash) still reserves its number.
    idx.next = idx.next.max(highest_file(v, id)? + 1);
    Ok(idx)
}

fn save_index(v: &FolderVault, id: &str, idx: &mut Index) -> VResult<()> {
    if idx.newer {
        return Err(VaultError::new(
            ErrorCode::ReadOnly,
            "The revision list was written by a newer version.",
        ));
    }
    let dir = ensure_dir_chain(&v.root, &[POSTAPAD_DIR, "revisions", id])?;
    let path = dir.join("index.json");
    let doc = json!({
        "v": 1,
        "next": idx.next,
        "revisions": idx.revisions.iter().map(RevisionInfo::to_json).collect::<Vec<_>>(),
        "pruned": idx.pruned.iter()
            .map(|p| json!({"at": p.at, "count": p.count, "size": p.size})).collect::<Vec<_>>(),
    });
    let bytes = serde_json::to_vec(&doc)
        .map_err(|_| VaultError::new(ErrorCode::Internal, "Could not encode the list."))?;
    match &idx.raw {
        Some(old) => match replace_atomic(&v.root, &path, &bytes, Some(sha256(old))) {
            Ok(()) => {}
            Err(ReplaceError::Changed) => return Err(VaultError::conflict(None)),
            Err(ReplaceError::Failed(e)) => return Err(e),
        },
        None => create_new_atomic(&v.root, &path, &bytes).map_err(|e| {
            if e.code == ErrorCode::AlreadyExists {
                VaultError::conflict(None)
            } else {
                e
            }
        })?,
    }
    idx.raw = Some(bytes);
    Ok(())
}

fn revision_bytes(v: &FolderVault, id: &str, rev: &str) -> VResult<Vec<u8>> {
    let path = dir_of(v, id)?.join(format!("{rev}.md"));
    fs::read(&path).map_err(|e| map_io(&e))
}

/// Writes `<seq>.md` for a new revision and records it at the front of the index (in memory).
#[allow(clippy::too_many_arguments)] // one value per stored field
fn add(
    v: &FolderVault,
    id: &str,
    idx: &mut Index,
    bytes: &[u8],
    reason: &str,
    restored_from: Option<&str>,
    note_rev: &Rev,
    authors: &[RevisionAuthor],
) -> VResult<RevisionInfo> {
    if idx.newer {
        return Err(VaultError::new(
            ErrorCode::ReadOnly,
            "The revision list was written by a newer version.",
        ));
    }
    let dir = ensure_dir_chain(&v.root, &[POSTAPAD_DIR, "revisions", id])?;
    let seq = idx.next;
    let target = dir.join(format!("{seq}.md"));
    create_new_atomic(&v.root, &target, bytes).map_err(|e| {
        if e.code == ErrorCode::AlreadyExists {
            VaultError::conflict(None)
        } else {
            e
        }
    })?;
    idx.next = seq + 1;
    let info = RevisionInfo {
        id: seq.to_string(),
        note_id: id.to_string(),
        at: now_ms(),
        note_rev: note_rev.clone(),
        size: bytes.len() as u64,
        reason: reason.to_string(),
        restored_from: restored_from.map(str::to_string),
        authors: authors.to_vec(),
    };
    idx.revisions.insert(0, info.clone());
    Ok(info)
}

/// Applies the policy to the in-memory index; returns the removed revisions, oldest first.
fn prune(
    idx: &mut Index,
    retention: Option<&RetentionPolicy>,
    protect: &[&str],
) -> Vec<RevisionInfo> {
    let Some(policy) = retention else {
        return Vec::new();
    };
    let oldest_first: Vec<RevisionInfo> = idx.revisions.iter().rev().cloned().collect();
    let items: Vec<RetentionItem<'_>> = oldest_first
        .iter()
        .map(|r| RetentionItem {
            id: &r.id,
            at: r.at,
            reason: &r.reason,
        })
        .collect();
    let plan = plan_retention(&items, now_ms(), &normalized(policy), protect);
    if plan.is_empty() {
        return Vec::new();
    }
    let removed: Vec<RevisionInfo> = plan.iter().map(|&i| oldest_first[i].clone()).collect();
    let gone: HashSet<&str> = removed.iter().map(|r| r.id.as_str()).collect();
    idx.revisions.retain(|r| !gone.contains(r.id.as_str()));
    idx.pruned.insert(
        0,
        PruneRecord {
            at: now_ms(),
            count: removed.len() as u64,
            size: removed.iter().map(|r| r.size).sum(),
        },
    );
    idx.pruned.truncate(PRUNE_LOG_LIMIT);
    removed
}

/// Removes the texts of pruned revisions; call only after the index without them is on disk.
fn remove_files(v: &FolderVault, id: &str, removed: &[RevisionInfo]) {
    if let Ok(dir) = dir_of(v, id) {
        for r in removed {
            let _ = fs::remove_file(dir.join(format!("{}.md", r.id)));
        }
    }
}

/// Appends the ledger lines of a revision change (when the setting is on): the new revisions, then
/// one `prune` per removed revision whose text is still on disk. Call before the index that lists
/// the change is written (see `commit`) and before the removed texts are deleted. A removed
/// revision whose text cannot be read gets no `prune` line: the failure is logged (no content)
/// and the verifier reports that revision as recorded but missing.
fn record_change(
    v: &mut FolderVault,
    id: &str,
    added: &[(Kind, &RevisionInfo, &[u8])],
    removed: &[RevisionInfo],
) -> VResult<()> {
    if v.ledger.is_none() {
        return Ok(());
    }
    let mut events: Vec<_> = added
        .iter()
        .map(|(kind, info, bytes)| ledger::content_event(*kind, id, &info.id, bytes))
        .collect();
    for r in removed {
        match revision_bytes(v, id, &r.id) {
            Ok(bytes) => events.push(ledger::prune_event(id, &r.id, &bytes)),
            Err(_) => eprintln!(
                "postapad: could not record the removal of revision {} of note {id} in the history ledger: its text cannot be read",
                r.id
            ),
        }
    }
    ledger::record(v, &events)
}

/// Records the change in the ledger first, then writes the index; when the index write fails, the
/// lines are cut back, so a failed change leaves neither a recorded nor an unrecorded revision.
fn commit(
    v: &mut FolderVault,
    id: &str,
    idx: &mut Index,
    added: &[(Kind, &RevisionInfo, &[u8])],
    removed: &[RevisionInfo],
) -> VResult<()> {
    let mark = ledger::mark(v);
    record_change(v, id, added, removed)?;
    if let Err(e) = save_index(v, id, idx) {
        ledger::rollback(v, mark);
        return Err(e);
    }
    Ok(())
}

fn emit_saved(ev: &mut Events, id: &str, rev: &RevisionInfo) {
    ev.push(WireEvent::Revision {
        change: RevisionChange::Saved,
        note_id: id.to_string(),
        revision_ids: vec![rev.id.clone()],
    });
}

fn emit_pruned(ev: &mut Events, id: &str, removed: &[RevisionInfo]) {
    if !removed.is_empty() {
        ev.push(WireEvent::Revision {
            change: RevisionChange::Pruned,
            note_id: id.to_string(),
            revision_ids: removed.iter().map(|r| r.id.clone()).collect(),
        });
    }
}

fn check_revision_id(rev: &str) -> VResult<()> {
    if rev.is_empty() || rev.len() > 64 {
        Err(VaultError::new(
            ErrorCode::InvalidInput,
            "Not a valid revision id.",
        ))
    } else {
        Ok(())
    }
}

/// Authors as a caller gave them: within the limits of `revisionAuthorsProblem`, else `invalid-input`.
fn check_authors(authors: &[RevisionAuthor]) -> VResult<()> {
    if authors.len() > MAX_REVISION_AUTHORS || !authors.iter().all(RevisionAuthor::is_valid) {
        Err(VaultError::new(
            ErrorCode::InvalidInput,
            "Not valid revision authors.",
        ))
    } else {
        Ok(())
    }
}

fn no_revision() -> VaultError {
    VaultError::new(ErrorCode::NotFound, "No such revision.")
}

// ---- operations ----

pub(crate) fn list_revisions(v: &mut FolderVault, note: &str) -> VResult<RevisionHistory> {
    let id = normalize_id(note)?;
    v.entry(&id)?;
    let idx = load_index(v, &id)?;
    Ok(RevisionHistory {
        revisions: idx.revisions,
        pruned: idx.pruned,
    })
}

pub(crate) fn read_revision(
    v: &mut FolderVault,
    note: &str,
    revision: &str,
) -> VResult<RevisionRecord> {
    check_revision_id(revision)?;
    let id = normalize_id(note)?;
    v.entry(&id)?;
    let idx = load_index(v, &id)?;
    let info = idx
        .revisions
        .into_iter()
        .find(|r| r.id == revision)
        .ok_or_else(no_revision)?;
    let bytes = revision_bytes(v, &id, &info.id).map_err(|e| {
        if e.code == ErrorCode::NotFound {
            no_revision()
        } else {
            e
        }
    })?;
    Ok(RevisionRecord {
        info,
        text: String::from_utf8_lossy(&bytes).into_owned(),
    })
}

/// A live note's id, current cache entry and stored bytes.
fn live_note(
    v: &mut FolderVault,
    ev: &mut Events,
    note: &str,
) -> VResult<(String, crate::scan::Entry)> {
    v.writable()?;
    let id = normalize_id(note)?;
    v.entry(&id)?;
    v.sync_note(ev, &id)?;
    let e = v.entry(&id)?.clone();
    Ok((id, e))
}

fn trashed_note() -> VaultError {
    VaultError::new(ErrorCode::Trashed, "The note is in the trash.")
}

pub(crate) fn save_revision(
    v: &mut FolderVault,
    ev: &mut Events,
    note: &str,
    reason: SaveReason,
    retention: Option<&RetentionPolicy>,
    authors: &[RevisionAuthor],
) -> VResult<SaveRevisionResult> {
    check_authors(authors)?;
    let (id, e) = live_note(v, ev, note)?;
    if e.trashed_at.is_some() {
        return Err(trashed_note());
    }
    let bytes = fs::read(v.entry_path(&e)?).map_err(|e| map_io(&e))?;
    let mut idx = load_index(v, &id)?;
    if let Some(latest) = idx.revisions.first()
        && latest.size == bytes.len() as u64
        && revision_bytes(v, &id, &latest.id).is_ok_and(|b| b == bytes)
    {
        return Ok(SaveRevisionResult {
            revision: latest.clone(),
            created: false,
            pruned: Vec::new(),
        });
    }
    let reason = match reason {
        SaveReason::Auto => "auto",
        SaveReason::Manual => "manual",
        SaveReason::BeforeAi => "before-ai",
    };
    ledger::ready(v)?;
    let info = add(v, &id, &mut idx, &bytes, reason, None, &e.rev, authors)?;
    let removed = prune(&mut idx, retention, &[info.id.as_str()]);
    commit(v, &id, &mut idx, &[(Kind::Save, &info, &bytes)], &removed)?;
    remove_files(v, &id, &removed);
    emit_saved(ev, &id, &info);
    emit_pruned(ev, &id, &removed);
    Ok(SaveRevisionResult {
        revision: info,
        created: true,
        pruned: removed,
    })
}

pub(crate) fn restore_revision(
    v: &mut FolderVault,
    ev: &mut Events,
    note: &str,
    revision: &str,
    expected: &Rev,
    retention: Option<&RetentionPolicy>,
    authors: &[RevisionAuthor],
) -> VResult<RestoreRevisionResult> {
    check_revision_id(revision)?;
    check_authors(authors)?;
    let (id, e) = live_note(v, ev, note)?;
    FolderVault::check_expected(&e, Some(expected))?;
    if e.trashed_at.is_some() {
        return Err(trashed_note());
    }
    let mut idx = load_index(v, &id)?;
    let source = idx
        .revisions
        .iter()
        .find(|r| r.id == revision)
        .ok_or_else(no_revision)?
        .id
        .clone();
    let source_bytes = revision_bytes(v, &id, &source).map_err(|err| {
        if err.code == ErrorCode::NotFound {
            no_revision()
        } else {
            err
        }
    })?;
    let current = fs::read(v.entry_path(&e)?).map_err(|e| map_io(&e))?;
    if source_bytes == current {
        return Ok(RestoreRevisionResult {
            summary: summary_of(&e),
            changed: false,
            before: None,
            restored: None,
            pruned: Vec::new(),
        });
    }
    let text = String::from_utf8(source_bytes.clone())
        .map_err(|_| VaultError::new(ErrorCode::ReadOnly, "The revision is not valid UTF-8."))?;

    ledger::ready(v)?;
    // 1. The text being replaced becomes a before-restore revision, unless the newest one holds it.
    let kept = match idx.revisions.first() {
        Some(l)
            if l.size == current.len() as u64
                && revision_bytes(v, &id, &l.id).is_ok_and(|b| b == current) =>
        {
            Some(l.clone())
        }
        _ => None,
    };
    let before = if let Some(k) = kept {
        k
    } else {
        let info = add(
            v,
            &id,
            &mut idx,
            &current,
            "before-restore",
            None,
            &e.rev,
            authors,
        )?;
        commit(
            v,
            &id,
            &mut idx,
            &[(Kind::BeforeRestore, &info, &current)],
            &[],
        )?;
        emit_saved(ev, &id, &info);
        info
    };

    // 2. The note gets the revision's text.
    let summary = v.write(ev, &id, &text, expected)?;

    // 3. That text becomes a restore revision; 4. the index (with pruning) is written.
    let restored = add(
        v,
        &id,
        &mut idx,
        &source_bytes,
        "restore",
        Some(&source),
        &summary.rev,
        authors,
    )?;
    let removed = prune(
        &mut idx,
        retention,
        &[before.id.as_str(), restored.id.as_str()],
    );
    commit(
        v,
        &id,
        &mut idx,
        &[(Kind::Restore, &restored, &source_bytes)],
        &removed,
    )?;
    remove_files(v, &id, &removed);
    emit_saved(ev, &id, &restored);
    emit_pruned(ev, &id, &removed);
    Ok(RestoreRevisionResult {
        summary,
        changed: true,
        before: Some(before),
        restored: Some(restored),
        pruned: removed,
    })
}
