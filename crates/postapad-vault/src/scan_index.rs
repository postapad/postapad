//! The persisted scan index: a cache of what the last scan learned about each note file, so that
//! opening a large vault only reads files that changed. It is never a source of truth. A missing,
//! unreadable, corrupt or foreign-version index is ignored and the result is the same as without
//! one, only slower.
//!
//! The index is device-local state, so it lives in a per-device cache directory outside the
//! vault (`<cache dir>/scan-index-<hash of the vault path>.json`), never inside a folder that a
//! cloud client or git may carry to another device. Line 1 of the file is a JSON header
//! (`version`, `facts`, `writtenAt`, `count`, `check`), the rest is a JSON array with one object
//! per live note. `check` is a 64-bit FNV-1a hash of the body bytes, so a torn or edited file is
//! rejected. `facts` names the parser that produced the cached facts; another value discards the
//! index.

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::{Map, Value, json};

use crate::fsops::{now_ms, token};
use crate::scan::{Class, Entry, Facts};
use crate::sha256::{hex, sha256};
use postapad_core::format::is_ulid;

/// Bumped whenever the entry layout or the meaning of a field changes.
pub(crate) const INDEX_VERSION: u64 = 1;
/// Names the parser behind the cached facts: the `postapad-core` parser version, bumped with every
/// change to the parser or to the facts derived from it (see `PARSER_VERSION`).
fn facts_version() -> String {
    format!("parser-{}", postapad_core::format::PARSER_VERSION)
}
/// The largest index file that is read.
const MAX_INDEX_BYTES: u64 = 64 * 1024 * 1024;
/// A file whose modification time is this close to (or after) the moment it was read (on the
/// file-system clock) cannot be trusted: the timestamp may not have ticked between two edits.
pub(crate) const UNRELIABLE_MS: i64 = 2000;

/// Whether an entry may be persisted and reused later.
fn reliable(e: &Entry) -> bool {
    e.mtime < e.seen - UNRELIABLE_MS
}

/// The index file for `root` inside the per-device `cache_dir`.
pub(crate) fn index_path(cache_dir: &Path, root: &Path) -> PathBuf {
    let h = hex(&sha256(root.to_string_lossy().as_bytes()));
    cache_dir.join(format!("{PREFIX}{}.json", &h[..24]))
}

const PREFIX: &str = "scan-index-";

fn fnv1a(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

fn static_frontmatter(s: &str) -> Option<&'static str> {
    ["none", "valid", "invalid"].into_iter().find(|k| *k == s)
}

fn static_read_only(s: &str) -> Option<&'static str> {
    ["invalid-utf8", "unsupported-version"]
        .into_iter()
        .find(|k| *k == s)
}

fn entry_json(e: &Entry) -> Value {
    let f = &e.facts;
    let mut m = Map::new();
    m.insert("group".into(), e.group.clone().into());
    m.insert("name".into(), e.file_name.clone().into());
    m.insert("id".into(), e.id.clone().into());
    m.insert("size".into(), e.size.into());
    m.insert("mtime".into(), e.mtime.into());
    m.insert("seen".into(), e.seen.into());
    m.insert("hash".into(), hex(&e.hash).into());
    m.insert("rev".into(), e.rev.clone().into());
    m.insert("fm".into(), f.frontmatter.into());
    m.insert("meta".into(), f.metadata.clone());
    if let Some(r) = f.read_only {
        m.insert("ro".into(), r.into());
    }
    if let Some(t) = &f.title {
        m.insert("title".into(), t.clone().into());
    }
    m.insert("shown".into(), f.display_title.clone().into());
    if let Some(c) = &f.created {
        m.insert("created".into(), c.clone().into());
    }
    Value::Object(m)
}

fn parse_hash(s: &str) -> Option<[u8; 32]> {
    if s.len() != 64 || !s.is_ascii() {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

fn entry_from_json(v: &Value) -> Option<Entry> {
    let s = |k: &str| v.get(k).and_then(Value::as_str);
    let id = s("id")?.to_string();
    if !is_ulid(&id) || id != id.to_uppercase() {
        return None;
    }
    let read_only = match s("ro") {
        Some(r) => Some(static_read_only(r)?),
        None => None,
    };
    let facts = Facts {
        frontmatter: static_frontmatter(s("fm")?)?,
        metadata: v.get("meta")?.clone(),
        text_id: Some(id.clone()),
        read_only,
        title: s("title").map(str::to_string),
        display_title: s("shown")?.to_string(),
        created: s("created").map(str::to_string),
        class: Class::Note,
    };
    Some(Entry {
        id,
        group: s("group")?.to_string(),
        file_name: s("name")?.to_string(),
        trashed_at: None,
        hash: parse_hash(s("hash")?)?,
        rev: s("rev")?.to_string(),
        size: v.get("size")?.as_u64()?,
        mtime: v.get("mtime")?.as_i64()?,
        seen: v.get("seen")?.as_i64()?,
        facts,
    })
}

/// Serializes the live notes. `written_at` is the moment the snapshot is taken.
pub(crate) fn encode(entries: &[Entry], written_at: i64) -> Vec<u8> {
    let list: Vec<Value> = entries
        .iter()
        .filter(|e| e.trashed_at.is_none() && matches!(e.facts.class, Class::Note) && reliable(e))
        .map(entry_json)
        .collect();
    let body = serde_json::to_vec(&Value::Array(list.clone())).unwrap_or_default();
    let header = json!({
        "version": INDEX_VERSION,
        "facts": facts_version(),
        "writtenAt": written_at,
        "count": list.len(),
        "check": format!("{:016x}", fnv1a(&body)),
    });
    let mut out = serde_json::to_vec(&header).unwrap_or_default();
    out.push(b'\n');
    out.extend_from_slice(&body);
    out
}

/// Parses an index file. Entries whose timestamp is unreliable are dropped. Any damage returns
/// `None`.
pub(crate) fn decode(bytes: &[u8]) -> Option<HashMap<String, Entry>> {
    let nl = bytes.iter().position(|b| *b == b'\n')?;
    let header: Value = serde_json::from_slice(&bytes[..nl]).ok()?;
    let body = &bytes[nl + 1..];
    if header.get("version")?.as_u64()? != INDEX_VERSION {
        return None;
    }
    if header.get("facts")?.as_str()? != facts_version() {
        return None;
    }
    if header.get("check")?.as_str()? != format!("{:016x}", fnv1a(body)) {
        return None;
    }
    let list: Vec<Value> = serde_json::from_slice(body).ok()?;
    if header.get("count")?.as_u64()? != list.len() as u64 {
        return None;
    }
    let mut out = HashMap::with_capacity(list.len());
    for v in &list {
        let e = entry_from_json(v)?;
        if !reliable(&e) {
            continue;
        }
        out.insert(e.id.clone(), e);
    }
    Some(out)
}

/// Loads the index file as the previous-scan cache; empty when there is none or it is broken.
/// Temporary files left by a write that was killed are removed.
pub(crate) fn load(path: &Path) -> HashMap<String, Entry> {
    remove_leftovers(path);
    let Ok(md) = fs::metadata(path) else {
        return HashMap::new();
    };
    if md.len() > MAX_INDEX_BYTES {
        return HashMap::new();
    }
    match fs::read(path) {
        Ok(bytes) => decode(&bytes).unwrap_or_default(),
        Err(_) => HashMap::new(),
    }
}

fn leftover_prefix(path: &Path) -> Option<String> {
    Some(format!("{}.", path.file_name()?.to_str()?))
}

fn remove_leftovers(path: &Path) {
    let (Some(dir), Some(prefix)) = (path.parent(), leftover_prefix(path)) else {
        return;
    };
    let Ok(rd) = fs::read_dir(dir) else { return };
    for item in rd.flatten() {
        let name = item.file_name();
        let name = name.to_string_lossy();
        if name.starts_with(&prefix) && name.ends_with(".tmp") {
            let _ = fs::remove_file(item.path());
        }
    }
}

/// Temp file next to the target, then a rename. Never touches the vault.
fn write_file(path: &Path, bytes: &[u8]) -> bool {
    let (Some(dir), Some(prefix)) = (path.parent(), leftover_prefix(path)) else {
        return false;
    };
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let tmp = dir.join(format!("{prefix}{}.tmp", token()));
    let ok = fs::File::create(&tmp)
        .and_then(|mut f| f.write_all(bytes).and_then(|()| f.sync_all()))
        .is_ok()
        && fs::rename(&tmp, path).is_ok();
    if !ok {
        let _ = fs::remove_file(&tmp);
    }
    ok
}

/// A cheap summary of what the index would contain, to tell whether a new write is needed.
pub(crate) fn fingerprint(notes: &HashMap<String, Entry>) -> u64 {
    let mut acc = notes.len() as u64;
    for e in notes.values() {
        if e.trashed_at.is_some() {
            continue;
        }
        let h = u64::from_le_bytes([
            e.hash[0], e.hash[1], e.hash[2], e.hash[3], e.hash[4], e.hash[5], e.hash[6], e.hash[7],
        ]);
        acc = acc.wrapping_add(h ^ e.mtime.cast_unsigned().rotate_left(17) ^ e.size);
    }
    acc
}

/// Writes the index on a background thread, one write at a time; a newer snapshot wins.
/// Dropping the saver waits for every pending write, so a closed vault never leaves a write
/// running into a later open of the same folder.
pub(crate) struct Saver {
    path: Option<PathBuf>,
    state: Arc<Mutex<u64>>,
    next: u64,
    pending: Vec<std::thread::JoinHandle<()>>,
}

impl Saver {
    /// `path` is the index file; `None` disables the index.
    pub fn new(path: Option<PathBuf>) -> Saver {
        Saver {
            path,
            state: Arc::new(Mutex::new(0)),
            next: 0,
            pending: Vec::new(),
        }
    }

    /// Waits until every write started so far has finished.
    pub fn flush(&mut self) {
        for handle in self.pending.drain(..) {
            let _ = handle.join();
        }
    }

    /// Takes a snapshot of the live notes now and writes it in the background. A failure is
    /// ignored: the index is only a cache.
    pub fn save(&mut self, notes: &HashMap<String, Entry>) {
        let Some(path) = self.path.clone() else {
            return;
        };
        let snapshot: Vec<Entry> = notes
            .values()
            .filter(|e| e.trashed_at.is_none())
            .cloned()
            .collect();
        self.next += 1;
        let generation = self.next;
        let written_at = now_ms();
        let state = Arc::clone(&self.state);
        self.pending.retain(|h| !h.is_finished());
        let spawned = std::thread::Builder::new()
            .name("scan-index".into())
            .spawn(move || {
                let bytes = encode(&snapshot, written_at);
                let mut last = state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if generation <= *last {
                    return;
                }
                if write_file(&path, &bytes) {
                    *last = generation;
                }
            });
        if let Ok(handle) = spawned {
            self.pending.push(handle);
        }
    }
}

impl Drop for Saver {
    fn drop(&mut self) {
        self.flush();
    }
}
