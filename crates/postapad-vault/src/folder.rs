//! `FolderVault`: the folder-backed implementation of the `Vault` trait.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io;
use std::path::{Path, PathBuf};

use postapad_core::format::{
    FileNameSource, FilenameStrategy, UlidGenerator, collision_key, file_name_for, is_ulid,
    resolve_collision,
};
use serde_json::{Value, json};

use crate::api::{
    BlobInfo, CancelFlag, Capabilities, CreateItem, Detail, ErrorCode, Events, ForeignChange,
    ForeignFile, ForeignRecord, GroupChange, GroupTrashResult, Limits, ListScope, MAX_NOTE_BYTES,
    NoteChange, NoteRecord, NoteSummary, ReconcileScope, RestoreRevisionResult, RetentionPolicy,
    Rev, RevisionAuthor, RevisionHistory, RevisionRecord, SaveReason, SaveRevisionResult, VResult,
    Vault, VaultError, VaultFileChange, VaultFileRecord, VaultInfo, VaultSnapshot, VerifyProblem,
    VerifyReport, WireEvent,
};
use crate::confine::{
    ensure_dir_chain, invalid, map_io, safe_path, split_relative, validate_group,
    validate_group_nonempty,
};
use crate::fsops::{
    POSTAPAD_DIR, ReplaceError, create_new_atomic, fill_random, now_ms, rename_new, replace_atomic,
    system_time_ms, token, touch_now,
};
use crate::scan::{
    BEAT_EVERY, Beat, Class, Entry, Facts, Scan, facts_of, foreign_rev, note_rev, scan,
    scan_forced, scan_with_progress, scan_with_progress_beat, vault_file_rev,
};
use crate::sha256::sha256;
use crate::watch::watched_path;
use crate::{blobs, revisions, scan_index};

/// How to open a vault folder.
#[derive(Debug, Clone, Default)]
pub struct OpenOptions {
    /// Create the folder (one level; the parent must exist) when it is missing.
    pub create: bool,
    /// Per-device directory (outside any synced folder) for the scan index. `None` turns the
    /// index off.
    pub cache_dir: Option<PathBuf>,
}

/// Why a vault could not be opened (the sidecar maps these to exit codes 3 and 4).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenError {
    /// Missing, not a folder, not listable, a relative path, or `.postapad` is a link.
    NotAvailable,
    /// Another sidecar holds the vault lock.
    Locked,
    Io,
}

const VAULT_FILE_NAMES: [&str; 1] = ["labels.json"];
/// The one folder of vault files today (`.postapad/skills/<id>.md`).
const SKILLS_DIR: &str = "skills";

/// `skills/<id>.md` with `<id>` = `[a-z0-9][a-z0-9-]{0,39}` (the same rule as the TypeScript twin).
fn skill_id_of(name: &str) -> Option<&str> {
    let id = name.strip_prefix("skills/")?.strip_suffix(".md")?;
    let b = id.as_bytes();
    let ok = !b.is_empty()
        && b.len() <= 40
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-');
    ok.then_some(id).filter(|id| !is_reserved_stem(id))
}

/// Windows device names (`con`, `nul`, `com1`, ...): a file with such a stem cannot be stored there.
fn is_reserved_stem(stem: &str) -> bool {
    matches!(stem, "con" | "prn" | "aux" | "nul")
        || (stem.len() == 4
            && (stem.starts_with("com") || stem.starts_with("lpt"))
            && matches!(stem.as_bytes()[3], b'1'..=b'9'))
}

pub struct FolderVault {
    pub(crate) root: PathBuf,
    info: VaultInfo,
    naming: FilenameStrategy,
    rename_on_title: bool,
    pub(crate) notes: HashMap<String, Entry>,
    foreign: Vec<ForeignFile>,
    groups: Vec<String>,
    index: scan_index::Saver,
    index_fp: u64,
    index_saved: Option<std::time::Instant>,
    // Whether scans may probe the file-system clock: only a writable vault that keeps an index.
    clock_probe: bool,
    /// The history ledger this device appends to, while the setting is on (none at open).
    pub(crate) ledger: Option<crate::ledger::Writer>,
    /// Id of this device's ledger in this session: set when appending is turned on, kept when it
    /// is turned off (none at open; the client names it again).
    pub(crate) ledger_id: Option<String>,
    // Declared last so it is dropped after `index`: the folder stays locked until the pending
    // index write has finished.
    _lock: Option<File>,
}

pub(crate) struct DirItem {
    pub(crate) name: String,
    pub(crate) is_dir: bool,
    pub(crate) is_link: bool,
}

pub(crate) fn list_dir(dir: &Path) -> VResult<Vec<DirItem>> {
    let mut out = Vec::new();
    for item in fs::read_dir(dir).map_err(|e| map_io(&e))?.flatten() {
        let Ok(name) = item.file_name().into_string() else {
            continue;
        };
        let Ok(ft) = item.file_type() else { continue };
        out.push(DirItem {
            name,
            is_dir: ft.is_dir(),
            is_link: ft.is_symlink(),
        });
    }
    Ok(out)
}

fn names_of(items: &[DirItem]) -> Vec<String> {
    items.iter().map(|i| i.name.clone()).collect()
}

pub(crate) fn utf16_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn walk_groups(root: &Path) -> VResult<Vec<String>> {
    let mut out = Vec::new();
    let mut stack = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, group)) = stack.pop() {
        for item in list_dir(&dir)? {
            if !item.is_dir
                || item.is_link
                || item.name.starts_with('.')
                || (group.is_empty() && item.name.eq_ignore_ascii_case("attachments"))
            {
                continue;
            }
            let g = if group.is_empty() {
                item.name.clone()
            } else {
                format!("{group}/{}", item.name)
            };
            if validate_group(&g).is_ok() {
                out.push(g.clone());
            }
            stack.push((dir.join(&item.name), g));
        }
    }
    out.sort_by(|a, b| utf16_cmp(a, b));
    Ok(out)
}

pub(crate) fn summary_of(e: &Entry) -> NoteSummary {
    NoteSummary {
        id: e.id.clone(),
        rev: e.rev.clone(),
        group: e.group.clone(),
        path: e.rel_path(),
        size: e.size,
        modified_at: e.mtime,
        trashed_at: e.trashed_at,
        frontmatter: e.facts.frontmatter,
        metadata: e.facts.metadata.clone(),
        text_id: e.facts.text_id.clone(),
        read_only: e.facts.read_only,
        title: e.facts.title.clone(),
    }
}

pub(crate) fn normalize_id(id: &str) -> VResult<String> {
    if is_ulid(id) {
        Ok(id.to_uppercase())
    } else {
        Err(invalid("Not a valid note id."))
    }
}

fn is_in_group(group: &str, root: &str) -> bool {
    group == root
        || (group.len() > root.len()
            && group.starts_with(root)
            && group.as_bytes()[root.len()] == b'/')
}

pub(crate) fn mtime_of(path: &Path) -> i64 {
    fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .map_or_else(now_ms, system_time_ms)
}

fn not_found(msg: &'static str) -> VaultError {
    VaultError::new(ErrorCode::NotFound, msg)
}

fn too_large() -> VaultError {
    VaultError::new(ErrorCode::QuotaExceeded, "The text is too large.")
        .with_detail(Detail::NoteTooLarge)
}

impl FolderVault {
    /// Opens (and with `create`, creates) the vault folder, takes the lock, recovers leftover
    /// temporary files and scans the folder.
    pub fn open(path: &Path, options: OpenOptions) -> Result<FolderVault, OpenError> {
        Self::open_with_progress(path, options, &mut |_, _| {})
    }

    /// Like [`FolderVault::open`], calling `progress(files_done, files_total)` while the scan
    /// reads files (rate-limited: about every 100 ms or 1 %; the total is known from the first call).
    pub fn open_with_progress(
        path: &Path,
        options: OpenOptions,
        progress: &mut dyn FnMut(u64, u64),
    ) -> Result<FolderVault, OpenError> {
        if !path.is_absolute() {
            return Err(OpenError::NotAvailable);
        }
        match fs::metadata(path) {
            Ok(md) if md.is_dir() => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound && options.create => {
                fs::create_dir(path).map_err(|_| OpenError::NotAvailable)?;
            }
            _ => return Err(OpenError::NotAvailable),
        }
        let root = fs::canonicalize(path).map_err(|_| OpenError::NotAvailable)?;
        fs::read_dir(&root).map_err(|_| OpenError::NotAvailable)?;
        let pdir = root.join(POSTAPAD_DIR);
        let mut read_only = false;
        match fs::symlink_metadata(&pdir) {
            Ok(md) if md.file_type().is_symlink() || !md.is_dir() => {
                return Err(OpenError::NotAvailable);
            }
            Ok(_) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => match fs::create_dir(&pdir) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::PermissionDenied => read_only = true,
                Err(_) => return Err(OpenError::Io),
            },
            Err(_) => return Err(OpenError::Io),
        }
        let mut lock = None;
        if !read_only {
            let f = fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .write(true)
                .open(pdir.join("lock"))
                .map_err(|_| OpenError::Io)?;
            match f.try_lock() {
                Ok(()) => lock = Some(f),
                Err(fs::TryLockError::WouldBlock) => return Err(OpenError::Locked),
                Err(fs::TryLockError::Error(_)) => return Err(OpenError::Io),
            }
        }
        let (vault_id, naming, rename_on_title, newer) = read_vault_json(&root, read_only);
        read_only |= newer;
        if !read_only {
            recover_tmp(&root);
        }
        let name = root
            .file_name()
            .map_or_else(String::new, |n| n.to_string_lossy().into_owned());
        let info = VaultInfo {
            id: vault_id,
            name,
            read_only,
            capabilities: Capabilities {
                kind: "folder",
                persistent: true,
                folders: true,
                file_names: true,
                blobs: true,
                external_changes: true,
                vault_files: true,
                revisions: true,
                text_search: false,
                foreign_files: true,
                revision_authors: true,
                revision_before_ai: true,
                ledger: true,
                ledger_read: true,
            },
            limits: Limits::standard(),
        };
        // Loading the index reads a file that grows with the vault, and recovery can take a while on
        // slow storage: report that the open is alive around both.
        let mut beat = Beat::new(BEAT_EVERY);
        beat.tick(progress);
        let index_file = options.cache_dir.map(|d| scan_index::index_path(&d, &root));
        let clock_probe = !read_only && index_file.is_some();
        if !read_only {
            // An index kept inside the vault by an earlier version would be synced to other
            // devices.
            let _ = fs::remove_file(root.join(POSTAPAD_DIR).join("scan-index.json"));
            // A crash during a clock probe leaves its file behind.
            crate::fsops::remove_clock_probes(&root);
        }
        let prev = index_file
            .as_deref()
            .map_or_else(HashMap::new, scan_index::load);
        beat.tick(progress);
        let mut v = FolderVault {
            index: scan_index::Saver::new(index_file),
            index_fp: scan_index::fingerprint(&prev),
            index_saved: None,
            clock_probe,
            ledger: None,
            ledger_id: None,
            root,
            info,
            naming,
            rename_on_title,
            notes: HashMap::new(),
            foreign: Vec::new(),
            groups: Vec::new(),
            _lock: lock,
        };
        let s = scan_with_progress(&v.root, &prev, &HashSet::new(), progress, clock_probe)
            .map_err(|_| OpenError::Io)?;
        v.adopt_scan(s);
        v.save_index_if_changed();
        Ok(v)
    }

    /// Writes the scan index in the background when the notes differ from what was last written,
    /// at most once every few seconds.
    fn save_index_if_changed(&mut self) {
        const MIN_GAP: std::time::Duration = std::time::Duration::from_secs(3);
        if self.info.read_only {
            return;
        }
        let fp = scan_index::fingerprint(&self.notes);
        if fp == self.index_fp {
            return;
        }
        if self.index_saved.is_some_and(|t| t.elapsed() < MIN_GAP) {
            return;
        }
        self.index.save(&self.notes);
        self.index_fp = fp;
        self.index_saved = Some(std::time::Instant::now());
    }

    fn adopt_scan(&mut self, s: Scan) {
        self.notes = s.notes;
        self.foreign = s.foreign;
        self.groups = s.groups;
    }

    pub(crate) fn writable(&self) -> VResult<()> {
        if self.info.read_only {
            Err(
                VaultError::new(ErrorCode::ReadOnly, "The vault is read-only.")
                    .with_detail(Detail::Permission),
            )
        } else {
            Ok(())
        }
    }

    fn abs(&self, rel: &str) -> VResult<PathBuf> {
        let segs: Vec<&str> = rel.split('/').collect();
        safe_path(&self.root, &segs)
    }

    pub(crate) fn entry(&self, id: &str) -> VResult<&Entry> {
        let id = normalize_id(id)?;
        self.notes
            .get(&id)
            .ok_or_else(|| not_found("No such note."))
    }

    pub(crate) fn entry_path(&self, e: &Entry) -> VResult<PathBuf> {
        self.abs(&e.rel_path())
    }

    /// Id and stored bytes of every note outside the trash (the ledger's note check).
    pub(crate) fn live_note_texts(&self) -> VResult<Vec<postapad_core::ledger::NoteInput>> {
        let mut out = Vec::new();
        for (id, e) in &self.notes {
            if e.trashed_at.is_some() {
                continue;
            }
            match fs::read(self.entry_path(e)?) {
                Ok(text) => out.push(postapad_core::ledger::NoteInput {
                    note_id: id.clone(),
                    text,
                }),
                Err(err) if err.kind() == io::ErrorKind::NotFound => {}
                Err(err) => return Err(map_io(&err)),
            }
        }
        Ok(out)
    }

    pub(crate) fn check_expected(e: &Entry, expected: Option<&Rev>) -> VResult<()> {
        match expected {
            Some(r) if *r != e.rev => Err(VaultError::conflict(Some(e.rev.clone()))),
            _ => Ok(()),
        }
    }

    /// Re-reads the note's file; when it differs from the cache, reconciles the whole vault.
    pub(crate) fn sync_note(&mut self, ev: &mut Events, id: &str) -> VResult<()> {
        let Some(e) = self.notes.get(id) else {
            return Ok(());
        };
        let stale = match fs::read(self.entry_path(e)?) {
            Ok(bytes) => sha256(&bytes) != e.hash,
            Err(_) => true,
        };
        if stale {
            self.reconcile_note(ev, id)?;
        }
        Ok(())
    }

    /// Existing folders are matched by NFC + case folding; missing ones are created when asked.
    /// Returns the absolute folder, the stored spelling of each segment and the paths created.
    /// A group that exists under another spelling (case or Unicode form) is a clash: only the stored
    /// spelling may name it. Checked before anything is created.
    fn check_spelling(&self, segs: &[&str]) -> VResult<()> {
        let mut cur = self.root.clone();
        for seg in segs {
            let items = list_dir(&cur)?;
            let key = collision_key(seg);
            let Some(item) = items.iter().find(|i| collision_key(&i.name) == key) else {
                return Ok(());
            };
            if item.name != *seg && item.is_dir {
                return Err(VaultError::new(
                    ErrorCode::AlreadyExists,
                    "A group with this name exists.",
                ));
            }
            cur.push(&item.name);
        }
        Ok(())
    }

    fn resolve_dir(
        &self,
        segs: &[&str],
        create: bool,
    ) -> VResult<(PathBuf, Vec<String>, Vec<String>)> {
        if create {
            self.writable()?;
        }
        let mut cur = self.root.clone();
        let mut stored: Vec<String> = Vec::new();
        let mut created = Vec::new();
        for seg in segs {
            let items = list_dir(&cur)?;
            let key = collision_key(seg);
            if let Some(item) = items.iter().find(|i| collision_key(&i.name) == key) {
                if item.is_link {
                    return Err(invalid("A link is not allowed inside a vault."));
                }
                if !item.is_dir {
                    return Err(VaultError::new(
                        ErrorCode::AlreadyExists,
                        "A file has this name.",
                    ));
                }
                cur.push(&item.name);
                stored.push(item.name.clone());
            } else if create {
                cur.push(seg);
                fs::create_dir(&cur).map_err(|e| map_io(&e))?;
                stored.push((*seg).to_string());
                created.push(stored.join("/"));
            } else {
                return Err(not_found("No such group."));
            }
        }
        Ok((cur, stored, created))
    }

    fn emit_created_groups(&mut self, ev: &mut Events, created: Vec<String>) {
        if created.is_empty() {
            return;
        }
        for p in created {
            ev.push(WireEvent::Group {
                change: GroupChange::Created,
                path: p.clone(),
                from: None,
            });
            if !self.groups.contains(&p) {
                self.groups.push(p);
            }
        }
        self.groups.sort_by(|a, b| utf16_cmp(a, b));
    }

    fn file_name_for_facts(
        &self,
        id: &str,
        facts: &Facts,
        existing: &[String],
        own: Option<&str>,
    ) -> String {
        let src = FileNameSource {
            title: &facts.display_title,
            id,
            created: facts.created.as_deref(),
            modified_date: None,
        };
        resolve_collision(&file_name_for(&src, self.naming), existing, own)
    }

    fn insert_note_file(
        &mut self,
        ev: &mut Events,
        bytes: &[u8],
        group: &str,
    ) -> VResult<NoteSummary> {
        self.writable()?;
        if bytes.len() > MAX_NOTE_BYTES {
            return Err(too_large());
        }
        let segs = validate_group(group)?;
        let facts = facts_of(bytes);
        let Some(id) = facts
            .text_id
            .clone()
            .filter(|_| matches!(facts.class, Class::Note))
        else {
            return Err(invalid("A new note needs a valid id in its frontmatter."));
        };
        if self.notes.contains_key(&id) {
            return Err(VaultError::new(
                ErrorCode::AlreadyExists,
                "A note with this id exists.",
            ));
        }
        self.check_spelling(&segs)?;
        let (dir, stored, created) = self.resolve_dir(&segs, true)?;
        let stored_group = stored.join("/");
        let mut name = String::new();
        for _ in 0..8 {
            let names = names_of(&list_dir(&dir)?);
            let candidate = self.file_name_for_facts(&id, &facts, &names, None);
            match create_new_atomic(&self.root, &dir.join(&candidate), bytes) {
                Ok(()) => {
                    name = candidate;
                    break;
                }
                Err(e) if e.code == ErrorCode::AlreadyExists => {}
                Err(e) => {
                    self.emit_created_groups(ev, created);
                    return Err(e);
                }
            }
        }
        if name.is_empty() {
            self.emit_created_groups(ev, created);
            return Err(VaultError::new(
                ErrorCode::AlreadyExists,
                "No free file name.",
            ));
        }
        let mtime = mtime_of(&dir.join(&name));
        let entry = Entry::from_bytes(&id, &stored_group, &name, None, bytes, facts, mtime);
        let summary = summary_of(&entry);
        self.notes.insert(id.clone(), entry);
        self.emit_created_groups(ev, created);
        ev.push(WireEvent::Note {
            change: NoteChange::Created,
            id,
            rev: Some(summary.rev.clone()),
        });
        Ok(summary)
    }

    /// Moves a live note's file into `dir`.
    fn relocate(&mut self, id: &str, dir: &Path, new_group: &str) -> VResult<()> {
        let e = self
            .notes
            .get(id)
            .cloned()
            .ok_or_else(|| not_found("No such note."))?;
        let src = self.entry_path(&e)?;
        let names = names_of(&list_dir(dir)?);
        let name = resolve_collision(&e.file_name, &names, None);
        let dst = dir.join(&name);
        rename_new(&src, &dst)?;
        touch_now(&dst);
        let bytes = fs::read(&dst).map_err(|e| map_io(&e))?;
        let mtime = mtime_of(&dst);
        if let Some(x) = self.notes.get_mut(id) {
            x.group = new_group.to_string();
            x.file_name = name;
            x.rev = note_rev(new_group, x.trashed_at, &bytes);
            x.mtime = mtime;
            x.seen = mtime;
        }
        Ok(())
    }

    /// Moves a trashed note's file back into `dir` and removes its trash record.
    fn restore_file(&mut self, id: &str, dir: &Path, group: &str) -> VResult<()> {
        let e = self
            .notes
            .get(id)
            .cloned()
            .ok_or_else(|| not_found("No such note."))?;
        let src = self.entry_path(&e)?;
        let names = names_of(&list_dir(dir)?);
        let name = resolve_collision(&e.file_name, &names, None);
        let dst = dir.join(&name);
        rename_new(&src, &dst)?;
        touch_now(&dst);
        let bytes = fs::read(&dst).map_err(|e| map_io(&e))?;
        let mtime = mtime_of(&dst);
        if let Some(x) = self.notes.get_mut(id) {
            x.trashed_at = None;
            x.group = group.to_string();
            x.file_name = name;
            x.rev = note_rev(group, None, &bytes);
            x.mtime = mtime;
            x.seen = mtime;
        }
        if let Some(tdir) = src.parent() {
            let _ = fs::remove_file(tdir.join("trash.json"));
            let _ = fs::remove_dir(tdir);
        }
        Ok(())
    }

    fn trash_one(&mut self, id: &str, trashed_at: i64) -> VResult<()> {
        let e = self
            .notes
            .get(id)
            .cloned()
            .ok_or_else(|| not_found("No such note."))?;
        let src = self.entry_path(&e)?;
        let tdir = ensure_dir_chain(&self.root, &[POSTAPAD_DIR, "trash", "notes", id])?;
        let names = names_of(&list_dir(&tdir)?);
        let name = resolve_collision(&e.file_name, &names, None);
        let meta = json!({"v": 1, "group": e.group, "fileName": name, "trashedAt": trashed_at})
            .to_string();
        match replace_atomic(&self.root, &tdir.join("trash.json"), meta.as_bytes(), None) {
            Ok(()) => {}
            Err(ReplaceError::Failed(err)) => return Err(err),
            Err(ReplaceError::Changed) => {
                return Err(VaultError::new(ErrorCode::Internal, "Unexpected state."));
            }
        }
        let dst = tdir.join(&name);
        rename_new(&src, &dst)?;
        let bytes = fs::read(&dst).map_err(|e| map_io(&e))?;
        if let Some(x) = self.notes.get_mut(id) {
            x.trashed_at = Some(trashed_at);
            x.file_name = name;
            x.rev = note_rev(&x.group, Some(trashed_at), &bytes);
        }
        Ok(())
    }

    fn rename_for_title(&mut self, id: &str) {
        if !self.rename_on_title || self.naming == FilenameStrategy::Id {
            return;
        }
        let Some(e) = self.notes.get(id).cloned() else {
            return;
        };
        let Ok(src) = self.entry_path(&e) else { return };
        let Some(dir) = src.parent() else { return };
        let Ok(items) = list_dir(dir) else { return };
        let target = self.file_name_for_facts(id, &e.facts, &names_of(&items), Some(&e.file_name));
        if target == e.file_name {
            return;
        }
        let dst = dir.join(&target);
        let ok = if collision_key(&target) == collision_key(&e.file_name) {
            fs::rename(&src, &dst).is_ok()
        } else {
            rename_new(&src, &dst).is_ok()
        };
        if ok && let Some(x) = self.notes.get_mut(id) {
            x.file_name = target;
        }
    }

    /// Rescan that always re-reads the file of note `id`, so a cache entry that disagrees with
    /// the disk (same size and timestamp, other content) is replaced instead of kept.
    fn reconcile_note(&mut self, ev: &mut Events, id: &str) -> VResult<()> {
        let mut forced = HashSet::new();
        if let Some(e) = self.notes.get(id) {
            forced.insert(e.rel_path());
        }
        self.reconcile_forced(ev, &forced)
    }

    /// Rescans the folder, replaces the cache and reports the differences as external events.
    fn reconcile_full(&mut self, ev: &mut Events) -> VResult<()> {
        self.reconcile_forced(ev, &HashSet::new())
    }

    /// Rescan where the files at `forced` paths are always re-read and compared by content.
    fn reconcile_forced(&mut self, ev: &mut Events, forced: &HashSet<String>) -> VResult<()> {
        let new = scan_forced(&self.root, &self.notes, forced, self.clock_probe)?;
        for g in &new.groups {
            if !self.groups.contains(g) {
                ev.push_external(WireEvent::Group {
                    change: GroupChange::Created,
                    path: g.clone(),
                    from: None,
                });
            }
        }
        let mut ids: Vec<&String> = self.notes.keys().chain(new.notes.keys()).collect();
        ids.sort();
        ids.dedup();
        for id in ids {
            match (self.notes.get(id), new.notes.get(id)) {
                (Some(_), None) => {
                    ev.push_external(WireEvent::Note {
                        change: NoteChange::Purged,
                        id: id.clone(),
                        rev: None,
                    });
                }
                (None, Some(n)) => {
                    ev.push_external(WireEvent::Note {
                        change: NoteChange::Created,
                        id: id.clone(),
                        rev: Some(n.rev.clone()),
                    });
                }
                (Some(o), Some(n)) if o.rev != n.rev => {
                    let change = if o.trashed_at != n.trashed_at {
                        if n.trashed_at.is_some() {
                            NoteChange::Trashed
                        } else {
                            NoteChange::Restored
                        }
                    } else if collision_key(&o.group) != collision_key(&n.group) {
                        NoteChange::Moved
                    } else {
                        NoteChange::Updated
                    };
                    ev.push_external(WireEvent::Note {
                        change,
                        id: id.clone(),
                        rev: Some(n.rev.clone()),
                    });
                }
                _ => {}
            }
        }
        let mut gone: Vec<&String> = self
            .groups
            .iter()
            .filter(|g| !new.groups.contains(g))
            .collect();
        gone.sort_by(|a, b| utf16_cmp(b, a));
        for g in gone {
            ev.push_external(WireEvent::Group {
                change: GroupChange::Deleted,
                path: g.clone(),
                from: None,
            });
        }
        let key = |f: &Vec<ForeignFile>| {
            f.iter()
                .map(|x| (x.path.clone(), x.rev.clone()))
                .collect::<Vec<_>>()
        };
        if key(&self.foreign) != key(&new.foreign) {
            ev.push_external(WireEvent::Foreign {
                change: ForeignChange::Changed,
            });
        }
        self.adopt_scan(new);
        Ok(())
    }

    /// Updates only the group list and the foreign list from the disk (after our own folder changes).
    fn refresh_layout(&mut self) -> VResult<()> {
        // Only the layout is kept, so the entries' timestamps are not needed.
        let s = scan(&self.root, &self.notes, false)?;
        self.foreign = s.foreign;
        self.groups = s.groups;
        Ok(())
    }

    fn vault_file_path(&self, name: &str) -> VResult<PathBuf> {
        if let Some(id) = skill_id_of(name) {
            return safe_path(&self.root, &[POSTAPAD_DIR, SKILLS_DIR, &format!("{id}.md")]);
        }
        if !VAULT_FILE_NAMES.contains(&name) {
            return Err(invalid("Not a known vault file name."));
        }
        safe_path(&self.root, &[POSTAPAD_DIR, name])
    }
}

fn read_vault_json(root: &Path, read_only: bool) -> (String, FilenameStrategy, bool, bool) {
    let path = root.join(POSTAPAD_DIR).join("vault.json");
    let gen_id = || {
        UlidGenerator::new(fill_random)
            .generate(u64::try_from(now_ms()).unwrap_or(0))
            .unwrap_or_else(|_| "01ARZ3NDEKTSV4RRFFQ69G5FAV".to_string())
    };
    if let Ok(bytes) = fs::read(&path)
        && let Ok(v) = serde_json::from_slice::<Value>(&bytes)
    {
        let newer = v
            .get("postapadVault")
            .and_then(Value::as_i64)
            .is_some_and(|n| n > 1);
        let id = v
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| is_ulid(s))
            .map_or_else(gen_id, str::to_uppercase);
        let naming = v
            .get("fileNaming")
            .and_then(Value::as_str)
            .and_then(FilenameStrategy::from_name)
            .unwrap_or(FilenameStrategy::Title);
        let rename = v
            .get("renameOnTitleChange")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        return (id, naming, rename, newer);
    }
    let id = gen_id();
    if !read_only && !path.exists() {
        let text = json!({"postapadVault": 1, "id": id, "fileNaming": "title", "renameOnTitleChange": true}).to_string();
        let _ = create_new_atomic(root, &path, text.as_bytes());
    }
    (id, FilenameStrategy::Title, true, false)
}

/// Moves files left in `.postapad/tmp` (a crash between the steps of a write) to
/// `.postapad/recovered/<time>/`. Nothing is deleted.
fn recover_tmp(root: &Path) {
    let tmp = root.join(POSTAPAD_DIR).join("tmp");
    let Ok(items) = list_dir(&tmp) else { return };
    let files: Vec<&DirItem> = items.iter().filter(|i| !i.is_link).collect();
    if files.is_empty() {
        return;
    }
    let stamp = now_ms().to_string();
    let Ok(dest) = ensure_dir_chain(root, &[POSTAPAD_DIR, "recovered", &stamp]) else {
        return;
    };
    for f in files {
        let _ = rename_new(&tmp.join(&f.name), &dest.join(&f.name));
    }
}

fn vault_file_record(name: &str, path: &Path, bytes: &[u8]) -> VaultFileRecord {
    let invalid = std::str::from_utf8(bytes).is_err();
    VaultFileRecord {
        name: name.to_string(),
        text: String::from_utf8_lossy(bytes).into_owned(),
        rev: vault_file_rev(name, bytes),
        size: bytes.len() as u64,
        modified_at: mtime_of(path),
        read_only: if invalid { Some("invalid-utf8") } else { None },
    }
}

impl Vault for FolderVault {
    fn info(&self) -> &VaultInfo {
        &self.info
    }

    fn list(&mut self, scope: ListScope) -> VResult<Vec<NoteSummary>> {
        let want_trash = scope == ListScope::Trash;
        Ok(self
            .notes
            .values()
            .filter(|e| e.trashed_at.is_some() == want_trash)
            .map(summary_of)
            .collect())
    }

    fn read(&mut self, id: &str) -> VResult<NoteRecord> {
        let e = self.entry(id)?;
        let bytes = fs::read(self.entry_path(e)?).map_err(|e| map_io(&e))?;
        let summary = if sha256(&bytes) == e.hash {
            summary_of(e)
        } else {
            // Changed outside since the last scan: describe what is on disk now.
            let mut fresh = e.clone();
            fresh.hash = sha256(&bytes);
            fresh.rev = note_rev(&fresh.group, fresh.trashed_at, &bytes);
            fresh.size = bytes.len() as u64;
            fresh.facts = facts_of(&bytes);
            summary_of(&fresh)
        };
        Ok(NoteRecord {
            summary,
            text: String::from_utf8_lossy(&bytes).into_owned(),
        })
    }

    fn read_many(&mut self, ids: &[String]) -> VResult<Vec<Option<NoteRecord>>> {
        if ids.len() > crate::api::MAX_READ_MANY {
            return Err(invalid("Too many ids."));
        }
        let mut norm = Vec::with_capacity(ids.len());
        for id in ids {
            norm.push(normalize_id(id)?);
        }
        let mut out = Vec::with_capacity(ids.len());
        for id in norm {
            if self.notes.contains_key(&id) {
                out.push(Some(self.read(&id)?));
            } else {
                out.push(None);
            }
        }
        Ok(out)
    }

    fn create(&mut self, ev: &mut Events, text: &str, group: &str) -> VResult<NoteSummary> {
        self.insert_note_file(ev, text.as_bytes(), group)
    }

    fn create_many(
        &mut self,
        ev: &mut Events,
        items: &[CreateItem],
        chunk: usize,
        progress: &mut dyn FnMut(usize, usize, &mut Events),
    ) -> VResult<Vec<Result<NoteSummary, VaultError>>> {
        if items.len() > crate::api::MAX_BATCH_ITEMS {
            return Err(invalid("Too many items."));
        }
        let chunk = chunk.clamp(1, 1000);
        let mut out = Vec::with_capacity(items.len());
        let mut full = false;
        for (i, item) in items.iter().enumerate() {
            let r = if full {
                Err(
                    VaultError::new(ErrorCode::QuotaExceeded, "The disk is full.")
                        .with_detail(Detail::DiskFull),
                )
            } else {
                self.insert_note_file(ev, item.text.as_bytes(), &item.group)
            };
            if let Err(e) = &r
                && e.code == ErrorCode::QuotaExceeded
                && e.detail == Some(Detail::DiskFull)
            {
                full = true;
            }
            out.push(r);
            if (i + 1) % chunk == 0 || i + 1 == items.len() {
                progress(i + 1, items.len(), ev);
            }
        }
        Ok(out)
    }

    fn write(
        &mut self,
        ev: &mut Events,
        id: &str,
        text: &str,
        expected: &Rev,
    ) -> VResult<NoteSummary> {
        self.writable()?;
        let id = normalize_id(id)?;
        let bytes = text.as_bytes();
        if bytes.len() > MAX_NOTE_BYTES {
            return Err(too_large());
        }
        self.entry(&id)?;
        self.sync_note(ev, &id)?;
        let e = self.entry(&id)?.clone();
        if e.trashed_at.is_some() {
            return Err(VaultError::new(
                ErrorCode::Trashed,
                "The note is in the trash.",
            ));
        }
        if e.facts.read_only == Some("invalid-utf8") {
            return Err(VaultError::new(
                ErrorCode::ReadOnly,
                "The file is not valid UTF-8.",
            ));
        }
        Self::check_expected(&e, Some(expected))?;
        let new_hash = sha256(bytes);
        if new_hash == e.hash {
            return Ok(summary_of(&e));
        }
        let path = self.entry_path(&e)?;
        match replace_atomic(&self.root, &path, bytes, Some(e.hash)) {
            Ok(()) => {}
            Err(ReplaceError::Changed) => {
                self.reconcile_note(ev, &id)?;
                let cur = self.notes.get(&id).map(|x| x.rev.clone());
                return Err(VaultError::conflict(cur));
            }
            Err(ReplaceError::Failed(err)) => return Err(err),
        }
        let mtime = mtime_of(&path);
        let old_title = e.facts.display_title.clone();
        if let Some(x) = self.notes.get_mut(&id) {
            x.hash = new_hash;
            x.rev = note_rev(&x.group, None, bytes);
            x.size = bytes.len() as u64;
            x.mtime = mtime;
            x.seen = mtime;
            x.facts = facts_of(bytes);
        }
        if self
            .notes
            .get(&id)
            .is_some_and(|x| x.facts.display_title != old_title)
        {
            self.rename_for_title(&id);
        }
        let s = summary_of(&self.notes[&id]);
        ev.push(WireEvent::Note {
            change: NoteChange::Updated,
            id,
            rev: Some(s.rev.clone()),
        });
        Ok(s)
    }

    fn move_note(
        &mut self,
        ev: &mut Events,
        id: &str,
        group: &str,
        expected: Option<&Rev>,
    ) -> VResult<NoteSummary> {
        self.writable()?;
        let id = normalize_id(id)?;
        let segs = validate_group(group)?;
        self.entry(&id)?;
        self.sync_note(ev, &id)?;
        let e = self.entry(&id)?.clone();
        if e.trashed_at.is_some() {
            return Err(VaultError::new(
                ErrorCode::Trashed,
                "The note is in the trash.",
            ));
        }
        Self::check_expected(&e, expected)?;
        let (dir, stored, created) = self.resolve_dir(&segs, true)?;
        let stored_group = stored.join("/");
        if collision_key(&stored_group) == collision_key(&e.group) {
            self.emit_created_groups(ev, created);
            return Ok(summary_of(&e));
        }
        let moved = self.relocate(&id, &dir, &stored_group);
        self.emit_created_groups(ev, created);
        moved?;
        let s = summary_of(&self.notes[&id]);
        ev.push(WireEvent::Note {
            change: NoteChange::Moved,
            id,
            rev: Some(s.rev.clone()),
        });
        Ok(s)
    }

    fn trash(&mut self, ev: &mut Events, id: &str, expected: Option<&Rev>) -> VResult<NoteSummary> {
        self.writable()?;
        let id = normalize_id(id)?;
        self.entry(&id)?;
        self.sync_note(ev, &id)?;
        let e = self.entry(&id)?.clone();
        if e.trashed_at.is_some() {
            return Err(VaultError::new(
                ErrorCode::Trashed,
                "The note is already in the trash.",
            ));
        }
        Self::check_expected(&e, expected)?;
        self.trash_one(&id, now_ms())?;
        let s = summary_of(&self.notes[&id]);
        ev.push(WireEvent::Note {
            change: NoteChange::Trashed,
            id,
            rev: Some(s.rev.clone()),
        });
        Ok(s)
    }

    fn restore(
        &mut self,
        ev: &mut Events,
        id: &str,
        expected: Option<&Rev>,
    ) -> VResult<NoteSummary> {
        self.writable()?;
        let id = normalize_id(id)?;
        self.entry(&id)?;
        self.sync_note(ev, &id)?;
        let e = self.entry(&id)?.clone();
        if e.trashed_at.is_none() {
            return Err(VaultError::new(
                ErrorCode::NotTrashed,
                "The note is not in the trash.",
            ));
        }
        Self::check_expected(&e, expected)?;
        let group = if validate_group(&e.group).is_ok() {
            e.group.clone()
        } else {
            String::new()
        };
        let segs = validate_group(&group)?;
        let (dir, stored, created) = self.resolve_dir(&segs, true)?;
        let stored_group = stored.join("/");
        let moved = self.restore_file(&id, &dir, &stored_group);
        self.emit_created_groups(ev, created);
        moved?;
        let s = summary_of(&self.notes[&id]);
        ev.push(WireEvent::Note {
            change: NoteChange::Restored,
            id,
            rev: Some(s.rev.clone()),
        });
        Ok(s)
    }

    fn purge(&mut self, ev: &mut Events, id: &str, expected: Option<&Rev>) -> VResult<()> {
        self.writable()?;
        let id = normalize_id(id)?;
        self.entry(&id)?;
        self.sync_note(ev, &id)?;
        let e = self.entry(&id)?.clone();
        if e.trashed_at.is_none() {
            return Err(VaultError::new(
                ErrorCode::NotTrashed,
                "The note is not in the trash.",
            ));
        }
        Self::check_expected(&e, expected)?;
        // The purge line goes first: a failed removal then reads as "present after removal".
        crate::ledger::ready(self)?;
        crate::ledger::record(self, &[crate::ledger::purge_event(&id)])?;
        // Exactly these places, nothing else.
        let targets: [Vec<&str>; 4] = [
            vec![POSTAPAD_DIR, "trash", "notes", &id],
            vec!["attachments", &id],
            vec![POSTAPAD_DIR, "trash", "attachments", &id],
            vec![POSTAPAD_DIR, "revisions", &id],
        ];
        for t in &targets {
            let p = safe_path(&self.root, t)?;
            if fs::symlink_metadata(&p).is_ok_and(|m| m.is_dir()) {
                fs::remove_dir_all(&p).map_err(|e| map_io(&e))?;
            }
        }
        let blobs = format!("{id}.json");
        let p = safe_path(&self.root, &[POSTAPAD_DIR, "blobs", &blobs])?;
        if fs::symlink_metadata(&p).is_ok_and(|m| m.is_file()) {
            fs::remove_file(&p).map_err(|e| map_io(&e))?;
        }
        self.notes.remove(&id);
        ev.push(WireEvent::Note {
            change: NoteChange::Purged,
            id,
            rev: None,
        });
        Ok(())
    }

    fn list_groups(&mut self) -> VResult<Vec<String>> {
        walk_groups(&self.root)
    }

    fn create_group(&mut self, ev: &mut Events, path: &str) -> VResult<()> {
        self.writable()?;
        let segs = validate_group_nonempty(path)?;
        self.check_spelling(&segs)?;
        let (_, _, created) = self.resolve_dir(&segs, true)?;
        self.emit_created_groups(ev, created);
        Ok(())
    }

    fn rename_group(&mut self, ev: &mut Events, from: &str, to: &str) -> VResult<()> {
        self.writable()?;
        let from_segs = validate_group_nonempty(from)?;
        let to_segs = validate_group_nonempty(to)?;
        self.reconcile_full(ev)?;
        let (from_abs, stored, _) = self.resolve_dir(&from_segs, false)?;
        if stored.join("/") != from {
            return Err(not_found("No such group."));
        }
        if from == to {
            return Ok(());
        }
        let from_key = collision_key(from);
        let to_key = collision_key(to);
        if to_key.starts_with(&format!("{from_key}/")) {
            return Err(invalid("A group cannot move into itself."));
        }
        let (parent_abs, parent_stored, created) =
            self.resolve_dir(&to_segs[..to_segs.len() - 1], true)?;
        let leaf = to_segs[to_segs.len() - 1];
        let items = list_dir(&parent_abs)?;
        let same_folder = to_key == from_key;
        if let Some(clash) = items
            .iter()
            .find(|i| collision_key(&i.name) == collision_key(leaf))
        {
            let is_source = same_folder && parent_abs.join(&clash.name) == from_abs;
            if !is_source {
                self.emit_created_groups(ev, created);
                return Err(VaultError::new(
                    ErrorCode::AlreadyExists,
                    "A group with this name exists.",
                ));
            }
        }
        let to_abs = parent_abs.join(leaf);
        let result = if same_folder {
            let tmp = parent_abs.join(format!(".rename-{}", token()));
            fs::rename(&from_abs, &tmp)
                .and_then(|()| fs::rename(&tmp, &to_abs))
                .map_err(|e| map_io(&e))
        } else {
            rename_new(&from_abs, &to_abs)
        };
        self.emit_created_groups(ev, created);
        result?;
        let mut new_to = parent_stored;
        new_to.push(leaf.to_string());
        let new_to = new_to.join("/");
        let mut moved: Vec<(String, String)> = self
            .notes
            .values()
            .filter(|e| e.trashed_at.is_none() && is_in_group(&e.group, from))
            .map(|e| (e.id.clone(), format!("{new_to}{}", &e.group[from.len()..])))
            .collect();
        moved.sort();
        ev.push(WireEvent::Group {
            change: GroupChange::Renamed,
            path: new_to.clone(),
            from: Some(from.to_string()),
        });
        for (id, new_group) in moved {
            let file_name = self.notes[&id].file_name.clone();
            let rel = if new_group.is_empty() {
                file_name
            } else {
                format!("{new_group}/{file_name}")
            };
            let bytes = fs::read(self.abs(&rel)?).map_err(|e| map_io(&e))?;
            if let Some(x) = self.notes.get_mut(&id) {
                x.group.clone_from(&new_group);
                x.rev = note_rev(&new_group, None, &bytes);
            }
            let rev = Some(self.notes[&id].rev.clone());
            ev.push(WireEvent::Note {
                change: NoteChange::Moved,
                id,
                rev,
            });
        }
        self.refresh_layout()
    }

    fn delete_group(&mut self, ev: &mut Events, path: &str) -> VResult<()> {
        self.writable()?;
        let segs = validate_group_nonempty(path)?;
        self.reconcile_full(ev)?;
        let (abs, stored, _) = self.resolve_dir(&segs, false)?;
        if stored.join("/") != path {
            return Err(not_found("No such group."));
        }
        if !list_dir(&abs)?.is_empty() {
            return Err(VaultError::new(
                ErrorCode::NotEmpty,
                "The group is not empty.",
            ));
        }
        fs::remove_dir(&abs).map_err(|e| map_io(&e))?;
        self.groups.retain(|g| g != path);
        ev.push(WireEvent::Group {
            change: GroupChange::Deleted,
            path: path.to_string(),
            from: None,
        });
        Ok(())
    }

    fn trash_group(&mut self, ev: &mut Events, path: &str) -> VResult<GroupTrashResult> {
        self.writable()?;
        let segs = validate_group_nonempty(path)?;
        self.reconcile_full(ev)?;
        let (_, stored, _) = self.resolve_dir(&segs, false)?;
        if stored.join("/") != path {
            return Err(not_found("No such group."));
        }
        let mut ids: Vec<String> = self
            .notes
            .values()
            .filter(|e| e.trashed_at.is_none() && is_in_group(&e.group, path))
            .map(|e| e.id.clone())
            .collect();
        ids.sort();
        let trashed_at = if ids.is_empty() { None } else { Some(now_ms()) };
        let mut notes = Vec::new();
        for id in &ids {
            self.trash_one(id, trashed_at.unwrap_or(0))?;
            let s = summary_of(&self.notes[id]);
            ev.push(WireEvent::Note {
                change: NoteChange::Trashed,
                id: id.clone(),
                rev: Some(s.rev.clone()),
            });
            notes.push(s);
        }
        // Folders bottom-up, only when empty: a folder that still holds other files is kept.
        let mut candidates: Vec<String> = walk_groups(&self.root)?
            .into_iter()
            .filter(|g| is_in_group(g, path))
            .collect();
        candidates.sort_by(|a, b| utf16_cmp(b, a));
        let mut removed = Vec::new();
        for g in candidates {
            let segs: Vec<&str> = g.split('/').collect();
            let abs = safe_path(&self.root, &segs)?;
            if fs::remove_dir(&abs).is_ok() {
                removed.push(g);
            }
        }
        for g in &removed {
            ev.push(WireEvent::Group {
                change: GroupChange::Deleted,
                path: g.clone(),
                from: None,
            });
        }
        self.refresh_layout()?;
        Ok(GroupTrashResult {
            trashed_at,
            notes,
            groups: removed,
        })
    }

    fn put_blob(
        &mut self,
        ev: &mut Events,
        note: &str,
        name: &str,
        bytes: &[u8],
        media_type: &str,
    ) -> VResult<BlobInfo> {
        blobs::put_blob(self, ev, note, name, bytes, media_type)
    }

    fn get_blob(&mut self, note: &str, name: &str) -> VResult<Vec<u8>> {
        blobs::get_blob(self, note, name)
    }

    fn list_blobs(&mut self, note: &str, include_trashed: bool) -> VResult<Vec<BlobInfo>> {
        blobs::list_blobs(self, note, include_trashed)
    }

    fn list_all_blobs(&mut self, include_trashed: bool) -> VResult<Vec<(String, BlobInfo)>> {
        blobs::list_all_blobs(self, include_trashed)
    }

    fn trash_blob(&mut self, ev: &mut Events, note: &str, name: &str) -> VResult<BlobInfo> {
        blobs::set_trashed(self, ev, note, name, true)
    }

    fn restore_blob(&mut self, ev: &mut Events, note: &str, name: &str) -> VResult<BlobInfo> {
        blobs::set_trashed(self, ev, note, name, false)
    }

    fn read_vault_file(&mut self, name: &str) -> VResult<VaultFileRecord> {
        let path = self.vault_file_path(name)?;
        let bytes = fs::read(&path).map_err(|e| map_io(&e))?;
        Ok(vault_file_record(name, &path, &bytes))
    }

    fn write_vault_file(
        &mut self,
        ev: &mut Events,
        name: &str,
        text: &str,
        expected: Option<&Rev>,
    ) -> VResult<VaultFileRecord> {
        self.writable()?;
        let path = self.vault_file_path(name)?;
        let bytes = text.as_bytes();
        if bytes.len() > MAX_NOTE_BYTES {
            return Err(too_large());
        }
        let current = match fs::read(&path) {
            Ok(b) => Some(b),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(map_io(&e)),
        };
        let current_rev = current.as_ref().map(|b| vault_file_rev(name, b));
        if expected != current_rev.as_ref() {
            return Err(VaultError::conflict(current_rev));
        }
        if current.is_none() && skill_id_of(name).is_some() {
            ensure_dir_chain(&self.root, &[POSTAPAD_DIR, SKILLS_DIR])?;
        }
        if let Some(cur) = &current {
            if cur == bytes {
                return Ok(vault_file_record(name, &path, cur));
            }
            if std::str::from_utf8(cur).is_err() {
                return Err(VaultError::new(
                    ErrorCode::ReadOnly,
                    "The file is not valid UTF-8.",
                ));
            }
            match replace_atomic(&self.root, &path, bytes, Some(sha256(cur))) {
                Ok(()) => {}
                Err(ReplaceError::Changed) => {
                    let now = fs::read(&path).ok().map(|b| vault_file_rev(name, &b));
                    return Err(VaultError::conflict(now));
                }
                Err(ReplaceError::Failed(e)) => return Err(e),
            }
        } else {
            create_new_atomic(&self.root, &path, bytes).map_err(|e| {
                if e.code == ErrorCode::AlreadyExists {
                    VaultError::conflict(fs::read(&path).ok().map(|b| vault_file_rev(name, &b)))
                } else {
                    e
                }
            })?;
        }
        let rec = vault_file_record(name, &path, bytes);
        ev.push(WireEvent::VaultFile {
            change: VaultFileChange::Written,
            name: name.to_string(),
            rev: rec.rev.clone(),
        });
        Ok(rec)
    }

    fn list_vault_files(&mut self, dir: &str) -> VResult<Vec<VaultFileRecord>> {
        if dir == "skills-removed" {
            return self.list_removed_skills();
        }
        if dir != SKILLS_DIR {
            return Err(invalid("Not a known vault file folder."));
        }
        let folder = safe_path(&self.root, &[POSTAPAD_DIR, SKILLS_DIR])?;
        let items = match fs::read_dir(&folder) {
            Ok(i) => i,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(map_io(&e)),
        };
        let mut out = Vec::new();
        for item in items {
            let item = item.map_err(|e| map_io(&e))?;
            let Some(file) = item.file_name().to_str().map(str::to_string) else {
                continue;
            };
            let name = format!("{SKILLS_DIR}/{file}");
            // Only plain files with a valid name; links, folders and other files are not skill files.
            if skill_id_of(&name).is_none() || !item.file_type().is_ok_and(|t| t.is_file()) {
                continue;
            }
            let path = item.path();
            let bytes = fs::read(&path).map_err(|e| map_io(&e))?;
            out.push(vault_file_record(&name, &path, &bytes));
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(out)
    }

    fn trash_vault_file(
        &mut self,
        ev: &mut Events,
        name: &str,
        expected: &Rev,
    ) -> VResult<VaultFileRecord> {
        self.writable()?;
        let Some(id) = skill_id_of(name) else {
            return Err(invalid("Not a folder vault file."));
        };
        let path = self.vault_file_path(name)?;
        let bytes = fs::read(&path).map_err(|e| map_io(&e))?;
        let current = vault_file_rev(name, &bytes);
        if &current != expected {
            return Err(VaultError::conflict(Some(current)));
        }
        let rec = vault_file_record(name, &path, &bytes);
        // Moved, never deleted: `.postapad/removed/<time>/<id>.md`.
        let stamp = now_ms().to_string();
        let dest = ensure_dir_chain(&self.root, &[POSTAPAD_DIR, "removed", &stamp])?;
        rename_new(&path, &dest.join(format!("{id}.md")))?;
        ev.push(WireEvent::VaultFile {
            change: VaultFileChange::Written,
            name: name.to_string(),
            rev: rec.rev.clone(),
        });
        Ok(rec)
    }

    fn list_revisions(&mut self, note: &str) -> VResult<RevisionHistory> {
        revisions::list_revisions(self, note)
    }

    fn read_revision(&mut self, note: &str, revision: &str) -> VResult<RevisionRecord> {
        revisions::read_revision(self, note, revision)
    }

    fn save_revision(
        &mut self,
        ev: &mut Events,
        note: &str,
        reason: SaveReason,
        retention: Option<&RetentionPolicy>,
        authors: &[RevisionAuthor],
    ) -> VResult<SaveRevisionResult> {
        revisions::save_revision(self, ev, note, reason, retention, authors)
    }

    fn restore_revision(
        &mut self,
        ev: &mut Events,
        note: &str,
        revision: &str,
        expected: &Rev,
        retention: Option<&RetentionPolicy>,
        authors: &[RevisionAuthor],
    ) -> VResult<RestoreRevisionResult> {
        revisions::restore_revision(self, ev, note, revision, expected, retention, authors)
    }

    fn ledger_status(&mut self) -> VResult<Option<crate::ledger::LedgerStatus>> {
        crate::ledger::status(self)
    }

    fn ledger_enable(
        &mut self,
        ledger_id: Option<&str>,
    ) -> VResult<crate::ledger::LedgerEnableResult> {
        crate::ledger::enable(self, ledger_id)
    }

    fn ledger_disable(&mut self) -> VResult<()> {
        crate::ledger::disable(self);
        Ok(())
    }

    fn ledger_read(&mut self, ledger_id: Option<&str>) -> VResult<crate::ledger::LedgerContents> {
        crate::ledger::read(self, ledger_id)
    }

    fn ledger_backfill(&mut self) -> VResult<crate::ledger::LedgerEnableResult> {
        crate::ledger::backfill(self)
    }

    fn ledger_verify(
        &mut self,
        anchors: &[String],
        note_ids: Option<Vec<String>>,
    ) -> VResult<postapad_core::ledger::VaultReport> {
        crate::ledger::verify(self, anchors, note_ids)
    }

    fn list_foreign(&mut self, cancel: &CancelFlag) -> VResult<Vec<ForeignFile>> {
        if cancel.is_cancelled() {
            return Err(VaultError::new(ErrorCode::Cancelled, "Cancelled."));
        }
        Ok(self.foreign.clone())
    }

    fn read_foreign(&mut self, path: &str) -> VResult<ForeignRecord> {
        split_relative(path, false)?;
        if !self.foreign.iter().any(|f| f.path == path) {
            return Err(not_found("No such file."));
        }
        let abs = self.abs(path)?;
        let bytes = fs::read(&abs).map_err(|e| map_io(&e))?;
        Ok(ForeignRecord {
            path: path.to_string(),
            text: String::from_utf8_lossy(&bytes).into_owned(),
            rev: foreign_rev(&bytes),
            size: bytes.len() as u64,
            modified_at: mtime_of(&abs),
            read_only: facts_of(&bytes).read_only,
        })
    }

    fn adopt_foreign(
        &mut self,
        ev: &mut Events,
        path: &str,
        text: &str,
        expected: &Rev,
    ) -> VResult<NoteSummary> {
        self.writable()?;
        split_relative(path, false)?;
        if !self.foreign.iter().any(|f| f.path == path) {
            return Err(not_found("No such file."));
        }
        let abs = self.abs(path)?;
        let current = fs::read(&abs).map_err(|e| map_io(&e))?;
        let cur_rev = foreign_rev(&current);
        if cur_rev != *expected {
            return Err(VaultError::conflict(Some(cur_rev)));
        }
        let bytes = text.as_bytes();
        if bytes.len() > MAX_NOTE_BYTES {
            return Err(too_large());
        }
        let facts = facts_of(bytes);
        let Some(id) = facts
            .text_id
            .clone()
            .filter(|_| matches!(facts.class, Class::Note))
        else {
            return Err(invalid("The text needs a valid id."));
        };
        if self.notes.contains_key(&id) {
            return Err(VaultError::new(
                ErrorCode::AlreadyExists,
                "A note with this id exists.",
            ));
        }
        let (group, file_name) = match path.rsplit_once('/') {
            Some((g, n)) => (g.to_string(), n.to_string()),
            None => (String::new(), path.to_string()),
        };
        validate_group(&group)?;
        match replace_atomic(&self.root, &abs, bytes, Some(sha256(&current))) {
            Ok(()) => {}
            Err(ReplaceError::Changed) => {
                return Err(VaultError::conflict(
                    fs::read(&abs).ok().map(|b| foreign_rev(&b)),
                ));
            }
            Err(ReplaceError::Failed(e)) => return Err(e),
        }
        let entry = Entry::from_bytes(&id, &group, &file_name, None, bytes, facts, mtime_of(&abs));
        let s = summary_of(&entry);
        self.notes.insert(id.clone(), entry);
        self.foreign.retain(|f| f.path != path);
        ev.push(WireEvent::Note {
            change: NoteChange::Created,
            id,
            rev: Some(s.rev.clone()),
        });
        ev.push(WireEvent::Foreign {
            change: ForeignChange::Changed,
        });
        Ok(s)
    }

    fn locate(&mut self, id: &str) -> VResult<(String, bool)> {
        let e = self.entry(id)?;
        Ok((e.rel_path(), e.trashed_at.is_some()))
    }

    fn resolve(&mut self, path: &str) -> VResult<Option<String>> {
        let segs = split_relative(path, false)?;
        let key = collision_key(&segs.join("/"));
        Ok(self
            .notes
            .values()
            .find(|e| collision_key(&e.rel_path()) == key)
            .map(|e| e.id.clone()))
    }

    fn reconcile(&mut self, ev: &mut Events, scope: ReconcileScope) -> VResult<()> {
        let result = self.reconcile_scope(ev, scope);
        self.save_index_if_changed();
        result
    }

    fn snapshot(&self) -> Box<dyn VaultSnapshot> {
        Box::new(FolderSnapshot {
            root: self.root.clone(),
        })
    }
}

impl FolderVault {
    /// Skill files moved to `.postapad/removed/<time>/<id>.md`, newest first (`modified_at` is the move time).
    fn list_removed_skills(&mut self) -> VResult<Vec<VaultFileRecord>> {
        let base = safe_path(&self.root, &[POSTAPAD_DIR, "removed"])?;
        let stamps = match fs::read_dir(&base) {
            Ok(i) => i,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(map_io(&e)),
        };
        let mut out = Vec::new();
        for stamp in stamps {
            let stamp = stamp.map_err(|e| map_io(&e))?;
            let Some(at) = stamp
                .file_name()
                .to_str()
                .and_then(|s| s.parse::<i64>().ok())
            else {
                continue;
            };
            if !stamp.file_type().is_ok_and(|t| t.is_dir()) {
                continue;
            }
            let Ok(files) = fs::read_dir(stamp.path()) else {
                continue;
            };
            for item in files.flatten() {
                let Some(file) = item.file_name().to_str().map(str::to_string) else {
                    continue;
                };
                let name = format!("{SKILLS_DIR}/{file}");
                if skill_id_of(&name).is_none() || !item.file_type().is_ok_and(|t| t.is_file()) {
                    continue;
                }
                let path = item.path();
                let Ok(bytes) = fs::read(&path) else {
                    continue;
                };
                let mut rec = vault_file_record(&name, &path, &bytes);
                rec.modified_at = at;
                out.push(rec);
            }
        }
        out.sort_by(|a, b| {
            b.modified_at
                .cmp(&a.modified_at)
                .then_with(|| a.name.cmp(&b.name))
        });
        Ok(out)
    }

    fn reconcile_scope(&mut self, ev: &mut Events, scope: ReconcileScope) -> VResult<()> {
        match scope {
            ReconcileScope::Full => self.reconcile_full(ev),
            ReconcileScope::Paths(list) => {
                let forced: HashSet<String> = list.iter().filter_map(|p| watched_path(p)).collect();
                if forced.is_empty() {
                    return Ok(());
                }
                self.reconcile_forced(ev, &forced)
            }
        }
    }
}

/// Read-only checks that run off the writer thread.
pub struct FolderSnapshot {
    pub(crate) root: PathBuf,
}

impl FolderSnapshot {
    /// The body of `verify`, with an explicit liveness interval (tests use a tiny one).
    pub(crate) fn verify_with_beat(
        &self,
        cancel: &CancelFlag,
        progress: &mut dyn FnMut(u64, u64),
        beat_every: std::time::Duration,
    ) -> VResult<VerifyReport> {
        // A verify only reports; it never persists an index, so it does not probe the clock. The
        // scan reports `(done, total)` while it reads and a count-less liveness frame while it
        // walks, so a slow or huge vault keeps the host's liveness timer re-armed.
        let s = scan_with_progress_beat(
            &self.root,
            &HashMap::new(),
            &HashSet::new(),
            progress,
            beat_every,
            false,
        )?;
        let mut problems = Vec::new();
        for f in &s.foreign {
            problems.push(VerifyProblem {
                path: Some(f.path.clone()),
                kind: format!("foreign-{}", f.reason.as_str()),
                message: "A .md file in a note location is not a note.".to_string(),
            });
        }
        let recovered = self.root.join(POSTAPAD_DIR).join("recovered");
        if let Ok(dirs) = list_dir(&recovered) {
            for d in dirs.into_iter().filter(|d| d.is_dir && !d.is_link) {
                for f in list_dir(&recovered.join(&d.name)).unwrap_or_default() {
                    problems.push(VerifyProblem {
                        path: Some(format!("{POSTAPAD_DIR}/recovered/{}/{}", d.name, f.name)),
                        kind: "recovered-file".to_string(),
                        message: "A temporary file from an interrupted save was kept.".to_string(),
                    });
                }
            }
        }
        if cancel.is_cancelled() {
            return Err(VaultError::new(ErrorCode::Cancelled, "Cancelled."));
        }
        Ok(VerifyReport {
            checked: s.checked,
            problems,
            changed_during_check: false,
        })
    }
}

impl VaultSnapshot for FolderSnapshot {
    fn verify(
        &self,
        cancel: &CancelFlag,
        progress: &mut dyn FnMut(u64, u64),
    ) -> VResult<VerifyReport> {
        self.verify_with_beat(cancel, progress, BEAT_EVERY)
    }

    fn search_candidates(&self, _text: &str, _cancel: &CancelFlag) -> VResult<Option<Vec<String>>> {
        Ok(None)
    }
}
