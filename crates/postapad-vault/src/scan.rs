//! Reading a vault folder into the in-memory cache: note facts, revs, foreign files, groups.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

use postapad_core::content::display_title;
use postapad_core::format::{
    CodeMode, FrontmatterState, KnownMetadata, ReadOnlyReason, UNTITLED, is_ulid, parse_note,
};
use serde_json::{Map, Value, json};

use crate::api::{ForeignFile, ForeignReason, MAX_NOTE_BYTES, Rev, VResult};
use crate::confine::{group_is_valid, map_io, safe_path, validate_file_name};
use crate::fsops::{POSTAPAD_DIR, system_time_ms};
use crate::sha256::{Sha256, hex, sha256};

/// What a note file's bytes say, read-only.
#[derive(Debug, Clone)]
pub(crate) struct Facts {
    pub frontmatter: &'static str,
    pub metadata: Value,
    pub text_id: Option<String>,
    pub read_only: Option<&'static str>,
    pub title: Option<String>,
    pub display_title: String,
    pub created: Option<String>,
    pub class: Class,
}

#[derive(Debug, Clone)]
pub(crate) enum Class {
    Note,
    Foreign(ForeignReason),
}

fn metadata_json(k: &KnownMetadata) -> Value {
    let mut m = Map::new();
    let mut put = |key: &str, v: Option<Value>| {
        if let Some(v) = v {
            m.insert(key.to_string(), v);
        }
    };
    put("id", k.id.clone().map(Value::from));
    put("created", k.created.clone().map(Value::from));
    put("updated", k.updated.clone().map(Value::from));
    put("title", k.title.clone().map(Value::from));
    put("topics", k.topics.as_ref().map(|t| json!(t)));
    put("labels", k.labels.as_ref().map(|t| json!(t)));
    put("start", k.start.clone().map(Value::from));
    put("due", k.due.clone().map(Value::from));
    put("color", k.color.clone().map(Value::from));
    put("shape", k.shape.clone().map(Value::from));
    put(
        "code",
        k.code.as_ref().map(|c| match c {
            CodeMode::Bool(b) => Value::from(*b),
            CodeMode::Language(s) => Value::from(s.clone()),
        }),
    );
    put("pinned", k.pinned.map(Value::from));
    put("archived", k.archived.map(Value::from));
    put("overview", k.overview.map(Value::from));
    put("source", k.source.clone().map(Value::from));
    put("ai-chat", k.ai_chat.clone().map(Value::from));
    put("postapad", k.postapad.map(Value::from));
    Value::Object(m)
}

/// Parses file bytes (invalid UTF-8 is decoded lossily and made read-only).
pub(crate) fn facts_of(bytes: &[u8]) -> Facts {
    let (text, invalid_utf8) = match std::str::from_utf8(bytes) {
        Ok(t) => (std::borrow::Cow::Borrowed(t), false),
        Err(_) => (String::from_utf8_lossy(bytes), true),
    };
    let parsed = parse_note(&text);
    let state = parsed.metadata.state;
    let (text_id, class) = match (&parsed.id, state) {
        (Some(id), _) => (Some(id.to_uppercase()), Class::Note),
        (None, FrontmatterState::None) => (None, Class::Foreign(ForeignReason::NoFrontmatter)),
        (None, FrontmatterState::Invalid) => {
            (None, Class::Foreign(ForeignReason::InvalidFrontmatter))
        }
        (None, FrontmatterState::Valid) => {
            let has_key = parsed.entries.iter().any(|e| e.key == "id");
            (
                None,
                Class::Foreign(if has_key {
                    ForeignReason::InvalidId
                } else {
                    ForeignReason::NoId
                }),
            )
        }
    };
    let shown = display_title(&parsed);
    let own = parsed
        .metadata
        .known
        .title
        .as_deref()
        .is_some_and(|t| !t.trim().is_empty());
    let title = if own || shown != UNTITLED {
        Some(shown.clone())
    } else {
        None
    };
    let read_only = if invalid_utf8 {
        Some("invalid-utf8")
    } else {
        parsed.read_only.map(ReadOnlyReason::as_str)
    };
    Facts {
        frontmatter: state.as_str(),
        metadata: metadata_json(&parsed.metadata.known),
        text_id,
        read_only,
        title,
        display_title: shown,
        created: parsed.metadata.known.created.clone(),
        class,
    }
}

/// Rev of a note: first 16 bytes of SHA-256 over the labelled group, state and file bytes.
pub(crate) fn note_rev(group: &str, trashed_at: Option<i64>, bytes: &[u8]) -> Rev {
    let mut h = Sha256::new();
    h.update(b"postapad-note-rev-1\0");
    h.update(group.as_bytes());
    h.update(b"\0");
    match trashed_at {
        Some(t) => h.update(format!("trash:{t}").as_bytes()),
        None => h.update(b"live"),
    }
    h.update(b"\0");
    h.update(bytes);
    hex(&h.finish()[..16])
}

/// Rev of a foreign file: same idea over its bytes only.
pub(crate) fn foreign_rev(bytes: &[u8]) -> Rev {
    let mut h = Sha256::new();
    h.update(b"postapad-foreign-rev-1\0");
    h.update(bytes);
    hex(&h.finish()[..16])
}

/// Rev of a vault file.
pub(crate) fn vault_file_rev(name: &str, bytes: &[u8]) -> Rev {
    let mut h = Sha256::new();
    h.update(b"postapad-vault-file-rev-1\0");
    h.update(name.as_bytes());
    h.update(b"\0");
    h.update(bytes);
    hex(&h.finish()[..16])
}

/// One note known to the cache.
#[derive(Debug, Clone)]
pub(crate) struct Entry {
    pub id: String,
    pub group: String,
    pub file_name: String,
    pub trashed_at: Option<i64>,
    pub hash: [u8; 32],
    pub rev: Rev,
    pub size: u64,
    pub mtime: i64,
    /// File-system-clock time taken just before the file was read. A modification time within
    /// two seconds of it cannot be told apart from a later same-size edit, so such an entry is
    /// never persisted in the scan index.
    pub seen: i64,
    pub facts: Facts,
}

impl Entry {
    /// Vault-relative path of the file.
    pub fn rel_path(&self) -> String {
        if self.trashed_at.is_some() {
            format!("{POSTAPAD_DIR}/trash/notes/{}/{}", self.id, self.file_name)
        } else if self.group.is_empty() {
            self.file_name.clone()
        } else {
            format!("{}/{}", self.group, self.file_name)
        }
    }

    pub fn from_bytes(
        id: &str,
        group: &str,
        file_name: &str,
        trashed_at: Option<i64>,
        bytes: &[u8],
        facts: Facts,
        mtime: i64,
    ) -> Entry {
        Entry {
            id: id.to_string(),
            group: group.to_string(),
            file_name: file_name.to_string(),
            trashed_at,
            hash: sha256(bytes),
            rev: note_rev(group, trashed_at, bytes),
            size: bytes.len() as u64,
            mtime,
            seen: mtime,
            facts,
        }
    }
}

pub(crate) struct Scan {
    pub notes: HashMap<String, Entry>,
    pub foreign: Vec<ForeignFile>,
    pub groups: Vec<String>,
    pub checked: u64,
}

fn utf16_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// Folders the vault scan never enters: hidden ones (`.git`, `.obsidian`, `.postapad`) and the
/// top-level `attachments` folder. The file watcher's stat walk uses the same rule.
pub(crate) fn is_skipped_dir(top_level: bool, name: &str) -> bool {
    name.starts_with('.') || (top_level && name.eq_ignore_ascii_case("attachments"))
}

fn is_md(name: &str) -> bool {
    name.len() > 3
        && name.is_char_boundary(name.len() - 3)
        && name[name.len() - 3..].eq_ignore_ascii_case(".md")
}

struct Candidate {
    entry: Entry,
}

/// A note file that has to be read during a scan.
struct ReadJob {
    path: std::path::PathBuf,
    rel: String,
    group: String,
    name: String,
    size: u64,
    mtime: i64,
    seen: i64,
    bad_location: bool,
}

enum ReadOut {
    Note(Box<Entry>),
    Foreign(ForeignFile),
}

/// How much of an oversized file is read to describe it (title, id): never the whole file.
const OVERSIZED_PREFIX_BYTES: u64 = 64 * 1024;

/// Reads at most `max` bytes of a file.
fn read_prefix(path: &Path, max: u64) -> Option<Vec<u8>> {
    use std::io::Read;
    let mut out = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(max)
        .read_to_end(&mut out)
        .ok()?;
    Some(out)
}

fn read_one(j: &ReadJob) -> Option<ReadOut> {
    let oversized = j.size > MAX_NOTE_BYTES as u64;
    let bytes = if oversized {
        read_prefix(&j.path, OVERSIZED_PREFIX_BYTES)?
    } else {
        fs::read(&j.path).ok()?
    };
    let facts = facts_of(&bytes);
    let reason = if oversized {
        Some(ForeignReason::TooLarge)
    } else if j.bad_location {
        Some(ForeignReason::InvalidLocation)
    } else if let Class::Foreign(r) = facts.class {
        Some(r)
    } else {
        None
    };
    match (reason, &facts.text_id) {
        (None, Some(id)) => {
            let mut e =
                Entry::from_bytes(id, &j.group, &j.name, None, &bytes, facts.clone(), j.mtime);
            e.seen = j.seen;
            Some(ReadOut::Note(Box::new(e)))
        }
        (Some(r), _) => {
            let mut f = foreign_file(&j.rel, r, &bytes, &facts, j.mtime);
            if oversized {
                // Describe the real file: its size, and a rev that changes with the size.
                f.size = j.size;
                let mut tagged = bytes.clone();
                tagged.extend_from_slice(&j.size.to_le_bytes());
                f.rev = foreign_rev(&tagged);
            }
            Some(ReadOut::Foreign(f))
        }
        (None, None) => None,
    }
}

/// Files read per round, so progress can be reported between rounds.
const READ_BATCH: usize = 128;

fn read_parallel(jobs: &[ReadJob]) -> Vec<ReadOut> {
    // A modest number: a large first scan is allowed to be slow, but it must not make the machine
    // unresponsive.
    const THREADS: usize = 8;
    if jobs.len() < 64 {
        return jobs.iter().filter_map(read_one).collect();
    }
    let chunk = jobs.len().div_ceil(THREADS);
    std::thread::scope(|s| {
        let handles: Vec<_> = jobs
            .chunks(chunk)
            .map(|c| s.spawn(move || c.iter().filter_map(read_one).collect::<Vec<_>>()))
            .collect();
        handles
            .into_iter()
            .flat_map(|h| h.join().unwrap_or_default())
            .collect()
    })
}

/// Reads the whole vault. `prev` lets unchanged files (same path, size and modification time) be
/// reused without reading them again. `probe_clock` allows a probe file in `.postapad` to learn the
/// file-system clock (only a writable vault that keeps a scan index may); without it the entries
/// read here get no reliable timestamp, so none is persisted.
pub(crate) fn scan(root: &Path, prev: &HashMap<String, Entry>, probe_clock: bool) -> VResult<Scan> {
    scan_forced(root, prev, &HashSet::new(), probe_clock)
}

/// True when `rel` is one of the `forced` paths or lies inside one of them (a folder).
fn is_forced(forced: &HashSet<String>, rel: &str) -> bool {
    if forced.is_empty() {
        return false;
    }
    if forced.contains(rel) {
        return true;
    }
    rel.match_indices('/')
        .any(|(i, _)| forced.contains(&rel[..i]))
}

/// Like [`scan`], but a file at a `forced` path (or inside a forced folder) is always read and
/// hashed, even when its size and modification time match the cache. A watcher batch forces the
/// paths it was told about, so an edit that keeps the size and lands in the same timestamp tick
/// is still seen.
pub(crate) fn scan_forced(
    root: &Path,
    prev: &HashMap<String, Entry>,
    forced: &HashSet<String>,
    probe_clock: bool,
) -> VResult<Scan> {
    scan_with_progress_beat(root, prev, forced, &mut |_, _| {}, BEAT_EVERY, probe_clock)
}

/// Rate limiter for liveness reports: `(0, 0)` means "still working, no count yet". Every phase
/// whose cost grows with the vault (trash pass, stat walk, index load) calls `tick` often; a report
/// goes out at most once per `every`, so a fast open sends none.
pub(crate) struct Beat {
    last: std::time::Instant,
    every: std::time::Duration,
}

impl Beat {
    pub(crate) fn new(every: std::time::Duration) -> Self {
        Self {
            last: std::time::Instant::now(),
            every,
        }
    }

    pub(crate) fn tick(&mut self, progress: &mut dyn FnMut(u64, u64)) {
        if self.last.elapsed() >= self.every {
            self.last = std::time::Instant::now();
            progress(0, 0);
        }
    }
}

/// How often a phase without a count reports that it is alive.
pub(crate) const BEAT_EVERY: std::time::Duration = std::time::Duration::from_secs(1);

/// Reports `(files_done, files_total)` while a scan reads files. The total is the number of note
/// files found by the stat pass and is known before the first read; files reused from the cache
/// count as done at once. Calls are rate-limited (about every 100 ms or every 1 %), the first call
/// carries the total with the reused count, and the last call has `done == total`. Before the
/// total is known (trash pass, stat walk) the callback gets `(0, 0)` about once a second, so a
/// caller can tell that the scan is alive; such a call carries no count.
pub type ScanProgress<'a> = &'a mut dyn FnMut(u64, u64);

struct Throttle {
    last: std::time::Instant,
    last_done: u64,
    total: u64,
}

impl Throttle {
    fn report(&mut self, done: u64, force: bool, progress: &mut dyn FnMut(u64, u64)) {
        // `(0, 0)` is reserved for liveness reports, so an empty vault reports nothing.
        if self.total == 0 {
            return;
        }
        let step = (self.total / 100).max(1);
        if force
            || self.last.elapsed() >= std::time::Duration::from_millis(100)
            || done >= self.last_done + step
        {
            self.last = std::time::Instant::now();
            self.last_done = done;
            progress(done, self.total);
        }
    }
}

/// Like [`scan_forced`], reporting progress through `progress`.
pub(crate) fn scan_with_progress(
    root: &Path,
    prev: &HashMap<String, Entry>,
    forced: &HashSet<String>,
    progress: ScanProgress<'_>,
    probe_clock: bool,
) -> VResult<Scan> {
    scan_with_progress_beat(root, prev, forced, progress, BEAT_EVERY, probe_clock)
}

/// [`scan_with_progress`] with an explicit liveness interval (tests use a tiny one).
pub(crate) fn scan_with_progress_beat(
    root: &Path,
    prev: &HashMap<String, Entry>,
    forced: &HashSet<String>,
    progress: ScanProgress<'_>,
    beat_every: std::time::Duration,
    probe_clock: bool,
) -> VResult<Scan> {
    let mut beat = Beat::new(beat_every);
    let prev_by_path: HashMap<String, &Entry> = prev.values().map(|e| (e.rel_path(), e)).collect();
    let mut notes: HashMap<String, Entry> = HashMap::new();
    let mut foreign: Vec<ForeignFile> = Vec::new();
    let mut groups: Vec<String> = Vec::new();
    let mut checked = 0u64;

    // Trashed notes first: they own their ids.
    let trash_root = root.join(POSTAPAD_DIR).join("trash").join("notes");
    if let Ok(rd) = fs::read_dir(&trash_root) {
        for item in rd.flatten() {
            let Ok(ft) = item.file_type() else { continue };
            if ft.is_symlink() || !ft.is_dir() {
                continue;
            }
            let Ok(dir_name) = item.file_name().into_string() else {
                continue;
            };
            if !is_ulid(&dir_name) {
                continue;
            }
            let id = dir_name.to_uppercase();
            beat.tick(progress);
            if let Some(e) = read_trashed(&item.path(), &id, prev.get(&id)) {
                notes.insert(id, e);
                checked += 1;
            }
        }
    }
    let mut cands: Vec<Candidate> = Vec::new();
    let mut reads: Vec<ReadJob> = Vec::new();
    let mut invalid_location: HashSet<String> = HashSet::new();
    let mut stack: Vec<(std::path::PathBuf, String)> = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, group)) = stack.pop() {
        let rd = fs::read_dir(&dir).map_err(|e| map_io(&e))?;
        beat.tick(progress);
        for item in rd.flatten() {
            beat.tick(progress);
            let Ok(name) = item.file_name().into_string() else {
                continue;
            };
            let Ok(ft) = item.file_type() else { continue };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                if is_skipped_dir(group.is_empty(), &name) {
                    continue;
                }
                let g = if group.is_empty() {
                    name.clone()
                } else {
                    format!("{group}/{name}")
                };
                if group_is_valid(&g) {
                    groups.push(g.clone());
                } else {
                    invalid_location.insert(g.clone());
                }
                stack.push((item.path(), g));
            } else if ft.is_file() && is_md(&name) {
                let Ok(md) = item.metadata() else { continue };
                let size = md.len();
                let mtime = md.modified().map_or(0, system_time_ms);
                let rel = if group.is_empty() {
                    name.clone()
                } else {
                    format!("{group}/{name}")
                };
                checked += 1;
                let bad_location = invalid_location.contains(&group)
                    || (!group.is_empty() && !group_is_valid(&group));
                if !bad_location
                    && size <= MAX_NOTE_BYTES as u64
                    && let Some(p) = prev_by_path.get(&rel)
                    && p.trashed_at.is_none()
                    && p.size == size
                    && p.mtime == mtime
                    && p.file_name == name
                    && !is_forced(forced, &rel)
                {
                    cands.push(Candidate {
                        entry: (*p).clone(),
                    });
                    continue;
                }
                reads.push(ReadJob {
                    path: item.path(),
                    rel,
                    group: group.clone(),
                    name,
                    size,
                    mtime,
                    seen: 0,
                    bad_location,
                });
            }
        }
    }
    // The reads are the cost of a cold scan (every file is opened and hashed, and the system may
    // inspect each new file), so they run on several threads.
    if !reads.is_empty() {
        // Without the probe the clock is unknown: `seen` stays 0 and nothing read here is persisted.
        let seen = if probe_clock {
            crate::fsops::fs_clock_ms(root)
        } else {
            0
        };
        for j in &mut reads {
            j.seen = seen;
        }
    }
    let total = (cands.len() + reads.len()) as u64;
    let mut throttle = Throttle {
        last: std::time::Instant::now(),
        last_done: 0,
        total,
    };
    let mut done = cands.len() as u64;
    throttle.report(done, true, progress);
    for batch in reads.chunks(READ_BATCH) {
        for out in read_parallel(batch) {
            match out {
                ReadOut::Note(e) => cands.push(Candidate { entry: *e }),
                ReadOut::Foreign(f) => foreign.push(f),
            }
        }
        done += batch.len() as u64;
        throttle.report(done, done >= total, progress);
    }
    if reads.is_empty() {
        throttle.report(done, true, progress);
    }

    // Duplicate ids: the file already mapped wins, else the smallest path in UTF-16 order.
    cands.sort_by(|a, b| utf16_cmp(&a.entry.rel_path(), &b.entry.rel_path()));
    let prev_path_of: HashMap<&str, String> = prev
        .values()
        .map(|e| (e.id.as_str(), e.rel_path()))
        .collect();
    let mut by_id: HashMap<String, Vec<Entry>> = HashMap::new();
    for c in cands {
        by_id.entry(c.entry.id.clone()).or_default().push(c.entry);
    }
    for (id, mut list) in by_id {
        if notes.contains_key(&id) {
            for e in list {
                foreign.push(duplicate_foreign(root, &e));
            }
            continue;
        }
        let pick = prev_path_of
            .get(id.as_str())
            .and_then(|p| list.iter().position(|e| &e.rel_path() == p))
            .unwrap_or(0);
        let winner = list.remove(pick);
        for e in list {
            foreign.push(duplicate_foreign(root, &e));
        }
        notes.insert(id, winner);
    }
    foreign.sort_by(|a, b| utf16_cmp(&a.path, &b.path));
    groups.sort_by(|a, b| utf16_cmp(a, b));
    Ok(Scan {
        notes,
        foreign,
        groups,
        checked,
    })
}

fn duplicate_foreign(root: &Path, e: &Entry) -> ForeignFile {
    let path = e.rel_path();
    let bytes = fs::read(root.join(&path)).unwrap_or_default();
    let mut f = foreign_file(&path, ForeignReason::DuplicateId, &bytes, &e.facts, e.mtime);
    f.text_id = Some(e.id.clone());
    f
}

pub(crate) fn foreign_file(
    rel: &str,
    reason: ForeignReason,
    bytes: &[u8],
    facts: &Facts,
    mtime: i64,
) -> ForeignFile {
    ForeignFile {
        path: rel.to_string(),
        reason,
        text_id: facts.text_id.clone(),
        size: bytes.len() as u64,
        modified_at: mtime,
        title: facts.title.clone(),
        rev: foreign_rev(bytes),
    }
}

/// Reads `trash.json` and the note file of one trashed note. The file name is validated and the
/// file is reached through `safe_path`. An oversized file is skipped; a file whose size and
/// modification time match the cached entry is not read again.
fn read_trashed(dir: &Path, id: &str, cached: Option<&Entry>) -> Option<Entry> {
    let meta_bytes = read_prefix(&dir.join("trash.json"), 1024 * 1024)?;
    let meta: Value = serde_json::from_slice(&meta_bytes).ok()?;
    let file_name = meta.get("fileName")?.as_str()?.to_string();
    let trashed_at = meta.get("trashedAt")?.as_i64()?;
    let group = meta
        .get("group")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    validate_file_name(&file_name).ok()?;
    let path = safe_path(dir, &[&file_name]).ok()?;
    let md = fs::symlink_metadata(&path).ok()?;
    if !md.is_file() || md.len() > MAX_NOTE_BYTES as u64 {
        return None;
    }
    let mtime = md.modified().map_or(0, system_time_ms);
    if let Some(c) = cached
        && c.trashed_at == Some(trashed_at)
        && c.file_name == file_name
        && c.group == group
        && c.size == md.len()
        && c.mtime == mtime
    {
        return Some(c.clone());
    }
    let bytes = fs::read(&path).ok()?;
    let facts = facts_of(&bytes);
    Some(Entry::from_bytes(
        id,
        &group,
        &file_name,
        Some(trashed_at),
        &bytes,
        facts,
        mtime,
    ))
}
