//! Attachments of a folder vault (`docs/STORAGE.md` section 7.5).
//!
//! In use: `attachments/<ID>/<name>`. Trashed: `.postapad/trash/attachments/<ID>/<name>`.
//! Metadata: `.postapad/blobs/<ID>.json` = `{"v":1,"files":{"<name>":{"type":"...","trashedAt":null}}}`.
//! The file's location is the truth about its state; the metadata supplies the media type and the
//! trash time. A file without a metadata entry (copied in by the user) has type `""`.
//!
//! One deliberate refinement of the web backends: `put_blob` over a trashed copy of the same name
//! puts the new bytes in use, but the trashed bytes are moved to `.postapad/recovered/` instead of
//! being deleted, so no user data is ever removed implicitly.

use std::fs;
use std::io;
use std::path::PathBuf;

use postapad_core::format::collision_key;
use serde_json::{Map, Value, json};

use crate::api::{
    BlobChange, BlobInfo, ErrorCode, Events, MAX_BLOB_BYTES, VResult, VaultError, WireEvent,
};
use crate::confine::{ensure_dir_chain, map_io, safe_path, validate_file_name};
use crate::folder::{FolderVault, list_dir, mtime_of, normalize_id, utf16_cmp};
use crate::fsops::{
    POSTAPAD_DIR, ReplaceError, create_new_atomic, now_ms, rename_new, replace_atomic, token,
};
use crate::sha256::sha256;

/// One attachment file found on disk.
struct Found {
    name: String,
    trashed: bool,
    path: PathBuf,
}

/// The parsed metadata file and the bytes it was read from (for the compare-before-replace step).
struct Meta {
    files: Map<String, Value>,
    raw: Option<Vec<u8>>,
    /// A newer format than this build knows: readable, never written.
    newer: bool,
}

fn not_found() -> VaultError {
    VaultError::new(ErrorCode::NotFound, "No such attachment.")
}

fn trashed_note() -> VaultError {
    VaultError::new(ErrorCode::Trashed, "The note is in the trash.")
}

fn meta_path(v: &FolderVault, id: &str) -> VResult<PathBuf> {
    let file = format!("{id}.json");
    safe_path(&v.root, &[POSTAPAD_DIR, "blobs", &file])
}

fn load_meta(v: &FolderVault, id: &str) -> VResult<Meta> {
    let path = meta_path(v, id)?;
    let raw = match fs::read(&path) {
        Ok(b) => b,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            return Ok(Meta {
                files: Map::new(),
                raw: None,
                newer: false,
            });
        }
        Err(e) => return Err(map_io(&e)),
    };
    let parsed: Option<Value> = serde_json::from_slice(&raw).ok();
    let Some(Value::Object(obj)) = parsed else {
        return Err(
            VaultError::new(ErrorCode::Unavailable, "The attachment list is unreadable.")
                .with_detail(crate::api::Detail::Io),
        );
    };
    let newer = obj.get("v").and_then(Value::as_u64).is_some_and(|n| n > 1);
    let files = match obj.get("files") {
        Some(Value::Object(f)) => f.clone(),
        _ => Map::new(),
    };
    Ok(Meta {
        files,
        raw: Some(raw),
        newer,
    })
}

fn save_meta(v: &FolderVault, id: &str, meta: &Meta) -> VResult<()> {
    if meta.newer {
        return Err(VaultError::new(
            ErrorCode::ReadOnly,
            "The attachment list was written by a newer version.",
        ));
    }
    ensure_dir_chain(&v.root, &[POSTAPAD_DIR, "blobs"])?;
    let path = meta_path(v, id)?;
    let bytes = serde_json::to_vec(&json!({"v": 1, "files": Value::Object(meta.files.clone())}))
        .map_err(|_| VaultError::new(ErrorCode::Internal, "Could not encode the list."))?;
    match &meta.raw {
        Some(old) => match replace_atomic(&v.root, &path, &bytes, Some(sha256(old))) {
            Ok(()) => Ok(()),
            Err(ReplaceError::Changed) => Err(VaultError::conflict(None)),
            Err(ReplaceError::Failed(e)) => Err(e),
        },
        None => create_new_atomic(&v.root, &path, &bytes).map_err(|e| {
            if e.code == ErrorCode::AlreadyExists {
                VaultError::conflict(None)
            } else {
                e
            }
        }),
    }
}

fn set_meta_entry(meta: &mut Meta, name: &str, media_type: Option<&str>, trashed_at: Option<i64>) {
    let old_type = meta
        .files
        .get(name)
        .and_then(|e| e.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let ty = media_type.map_or(old_type, str::to_string);
    meta.files.insert(
        name.to_string(),
        json!({"type": ty, "trashedAt": trashed_at}),
    );
}

/// Looks up the note: it must exist; `live` additionally requires it not to be in the trash.
fn note_id(v: &mut FolderVault, ev: &mut Events, id: &str, live: bool) -> VResult<String> {
    let id = normalize_id(id)?;
    v.entry(&id)?;
    v.sync_note(ev, &id)?;
    if live && v.entry(&id)?.trashed_at.is_some() {
        return Err(trashed_note());
    }
    Ok(id)
}

fn in_use_dir(v: &FolderVault, id: &str) -> VResult<PathBuf> {
    safe_path(&v.root, &["attachments", id])
}

fn trash_dir(v: &FolderVault, id: &str) -> VResult<PathBuf> {
    safe_path(&v.root, &[POSTAPAD_DIR, "trash", "attachments", id])
}

/// Every valid attachment file of the note, in use first.
fn files_of(v: &FolderVault, id: &str) -> VResult<Vec<Found>> {
    let mut out = Vec::new();
    for (dir, trashed) in [(in_use_dir(v, id)?, false), (trash_dir(v, id)?, true)] {
        let items = match list_dir(&dir) {
            Ok(items) => items,
            Err(e) if e.code == ErrorCode::NotFound => continue,
            Err(e) => return Err(e),
        };
        for item in items {
            if item.is_dir || item.is_link || validate_file_name(&item.name).is_err() {
                continue;
            }
            let path = dir.join(&item.name);
            out.push(Found {
                name: item.name,
                trashed,
                path,
            });
        }
    }
    Ok(out)
}

fn exact<'a>(files: &'a [Found], name: &str) -> Option<&'a Found> {
    files.iter().find(|f| f.name == name)
}

fn info_of(f: &Found, meta: &Meta) -> VResult<BlobInfo> {
    let md = fs::metadata(&f.path).map_err(|e| map_io(&e))?;
    let entry = meta.files.get(&f.name);
    let media_type = entry
        .and_then(|e| e.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let modified_at = mtime_of(&f.path);
    let trashed_at = if f.trashed {
        Some(
            entry
                .and_then(|e| e.get("trashedAt"))
                .and_then(Value::as_i64)
                .unwrap_or(modified_at),
        )
    } else {
        None
    };
    Ok(BlobInfo {
        name: f.name.clone(),
        size: md.len(),
        media_type,
        modified_at,
        trashed_at,
    })
}

/// Moves a trashed copy out of the way into `.postapad/recovered/`, never deleting it.
fn preserve_trashed(v: &FolderVault, id: &str, name: &str) -> VResult<()> {
    let src = trash_dir(v, id)?.join(name);
    let stamp = format!("{}-{}", now_ms(), token());
    let dest_dir = ensure_dir_chain(
        &v.root,
        &[POSTAPAD_DIR, "recovered", &stamp, "attachments", id],
    )?;
    rename_new(&src, &dest_dir.join(name))
}

pub(crate) fn put_blob(
    v: &mut FolderVault,
    ev: &mut Events,
    note: &str,
    name: &str,
    bytes: &[u8],
    media_type: &str,
) -> VResult<BlobInfo> {
    v.writable()?;
    validate_file_name(name)?;
    if bytes.len() > MAX_BLOB_BYTES {
        return Err(VaultError::new(
            ErrorCode::QuotaExceeded,
            "The attachment is too large.",
        ));
    }
    let id = note_id(v, ev, note, true)?;
    let files = files_of(v, &id)?;
    let key = collision_key(name);
    if files
        .iter()
        .any(|f| f.name != name && collision_key(&f.name) == key)
    {
        return Err(VaultError::new(
            ErrorCode::AlreadyExists,
            "An attachment with this name exists.",
        ));
    }
    let mut meta = load_meta(v, &id)?;
    if meta.newer {
        return Err(VaultError::new(
            ErrorCode::ReadOnly,
            "The attachment list was written by a newer version.",
        ));
    }
    let dir = ensure_dir_chain(&v.root, &["attachments", &id])?;
    let target = dir.join(name);
    let in_use = files.iter().find(|f| f.name == name && !f.trashed);
    if in_use.is_some() {
        let current = fs::read(&target).map_err(|e| map_io(&e))?;
        match replace_atomic(&v.root, &target, bytes, Some(sha256(&current))) {
            Ok(()) => {}
            Err(ReplaceError::Changed) => return Err(VaultError::conflict(None)),
            Err(ReplaceError::Failed(e)) => return Err(e),
        }
    } else {
        create_new_atomic(&v.root, &target, bytes).map_err(|e| {
            if e.code == ErrorCode::AlreadyExists {
                VaultError::conflict(None)
            } else {
                e
            }
        })?;
    }
    set_meta_entry(&mut meta, name, Some(media_type), None);
    if let Err(e) = save_meta(v, &id, &meta) {
        if in_use.is_none() {
            // The file was created by this call and nothing refers to it yet.
            let _ = fs::remove_file(&target);
        }
        return Err(e);
    }
    if files.iter().any(|f| f.name == name && f.trashed) {
        // Only after the put is complete; a failure here leaves the old trashed copy in the trash.
        let _ = preserve_trashed(v, &id, name);
    }
    let found = Found {
        name: name.to_string(),
        trashed: false,
        path: target,
    };
    let info = info_of(&found, &meta)?;
    ev.push(WireEvent::Blob {
        change: BlobChange::Put,
        note_id: id,
        name: name.to_string(),
    });
    Ok(info)
}

pub(crate) fn get_blob(v: &mut FolderVault, note: &str, name: &str) -> VResult<Vec<u8>> {
    validate_file_name(name)?;
    let id = normalize_id(note)?;
    v.entry(&id)?;
    let files = files_of(v, &id)?;
    let f = exact(&files, name).ok_or_else(not_found)?;
    fs::read(&f.path).map_err(|e| map_io(&e))
}

pub(crate) fn list_blobs(
    v: &mut FolderVault,
    note: &str,
    include_trashed: bool,
) -> VResult<Vec<BlobInfo>> {
    let id = normalize_id(note)?;
    v.entry(&id)?;
    let meta = load_meta(v, &id).unwrap_or(Meta {
        files: Map::new(),
        raw: None,
        newer: false,
    });
    let mut out = Vec::new();
    for f in files_of(v, &id)? {
        if f.trashed && (!include_trashed || files_in_use(&out, &f.name)) {
            continue;
        }
        if let Ok(info) = info_of(&f, &meta) {
            out.push(info);
        }
    }
    out.sort_by(|a, b| utf16_cmp(&a.name, &b.name));
    Ok(out)
}

pub(crate) fn list_all_blobs(
    v: &mut FolderVault,
    include_trashed: bool,
) -> VResult<Vec<(String, BlobInfo)>> {
    let mut ids: Vec<String> = v.notes.keys().cloned().collect();
    ids.sort();
    let mut out = Vec::new();
    for id in ids {
        for info in list_blobs(v, &id, include_trashed)? {
            out.push((id.clone(), info));
        }
    }
    Ok(out)
}

/// A trashed duplicate of a name that is also in use is hidden behind the in-use file.
fn files_in_use(listed: &[BlobInfo], name: &str) -> bool {
    listed.iter().any(|b| b.name == name)
}

pub(crate) fn set_trashed(
    v: &mut FolderVault,
    ev: &mut Events,
    note: &str,
    name: &str,
    trash: bool,
) -> VResult<BlobInfo> {
    v.writable()?;
    validate_file_name(name)?;
    let id = note_id(v, ev, note, false)?;
    let files = files_of(v, &id)?;
    let found = exact(&files, name).ok_or_else(not_found)?;
    let mut meta = load_meta(v, &id)?;
    if found.trashed == trash {
        return info_of(found, &meta);
    }
    let dest_dir = if trash {
        ensure_dir_chain(&v.root, &[POSTAPAD_DIR, "trash", "attachments", &id])?
    } else {
        ensure_dir_chain(&v.root, &["attachments", &id])?
    };
    let dest = dest_dir.join(name);
    if trash && fs::symlink_metadata(&dest).is_ok() {
        // An older trashed copy of this name (only possible through outside changes): keep it.
        preserve_trashed(v, &id, name)?;
    }
    rename_new(&found.path, &dest)?;
    let moved = Found {
        name: name.to_string(),
        trashed: trash,
        path: dest,
    };
    let at = trash.then(now_ms);
    set_meta_entry(&mut meta, name, None, at);
    save_meta(v, &id, &meta)?;
    let info = info_of(&moved, &meta)?;
    ev.push(WireEvent::Blob {
        change: if trash {
            BlobChange::Trashed
        } else {
            BlobChange::Restored
        },
        note_id: id,
        name: name.to_string(),
    });
    Ok(info)
}
