//! History ledger of a folder vault (`docs/LEDGER.md`): this device's
//! `.postapad/ledger/<ledgerId>.ledger`, appended by the vault's one writer while the setting is on,
//! and the inputs of `verifyVault` read from the folder (every `.ledger` and `.head` file, the
//! revisions under `.postapad/revisions/` and the notes).
//!
//! The device remembers its ledger id in its own settings, not in the vault, so the client names
//! the ledger when it turns appending on ([`Vault::ledger_enable`]). Within one session the vault
//! also keeps the id after appending is turned off, so the status still names the ledger and
//! turning appending on again continues it (section 4.5).
//!
//! Write order: a revision's ledger lines are appended before the revision index that lists it is
//! written (a failed index write cuts the lines back), and before the texts of pruned revisions or
//! a purged note are removed, so a failed append never leaves a revision that looks unrecorded, and
//! a crash in between leaves "revision missing" or "present after removal", never a silent gap. The
//! head is checked before the revision is written, so a damaged ledger fails the revision change
//! instead of half-recording it. Lines are appended in one write; a failed write is cut back. A
//! torn last line (a crash in the middle of an append) is cut back to the last line end when the
//! ledger is opened for appending.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use postapad_core::format::UlidGenerator;
use postapad_core::ledger::{
    Appender, Event, Head, Kind, LedgerFile, NoteInput, RevisionInput, StoredRevision, VaultReport,
    VerifyInput, content_hash, is_ledger_ulid, parse_head_file, plan_backfill, read_chain, receipt,
    verify_vault,
};
use serde_json::{Value, json};

use crate::api::{ErrorCode, VResult, VaultError};
use crate::confine::{ensure_dir_chain, map_io, safe_path};
use crate::folder::{FolderVault, list_dir};
use crate::fsops::{POSTAPAD_DIR, create_new_atomic, fill_random, now_ms, system_time_ms};

const LEDGER_DIR: &str = "ledger";
const LEDGER_EXT: &str = ".ledger";
const HEAD_EXT: &str = ".head";

fn damaged() -> VaultError {
    VaultError::new(ErrorCode::Unavailable, "The history ledger is damaged.")
}

fn invalid_id() -> VaultError {
    VaultError::new(ErrorCode::InvalidInput, "Not a valid ledger id.")
}

fn now() -> u64 {
    u64::try_from(now_ms()).unwrap_or(0)
}

fn ledger_path(root: &Path, id: &str) -> VResult<PathBuf> {
    safe_path(
        root,
        &[POSTAPAD_DIR, LEDGER_DIR, &format!("{id}{LEDGER_EXT}")],
    )
}

/// The ledger this device appends to while the setting is on.
pub(crate) struct Writer {
    id: String,
    path: PathBuf,
    /// File length after the last line this writer read or wrote.
    len: u64,
    appender: Appender,
    head_at: u64,
}

impl Writer {
    /// Continues an existing ledger; its chain must be intact. A torn last line, when it is the
    /// only defect, is cut back to the last line end first (a crash in the middle of an append):
    /// the cut is logged without any content, and receipts still show a cut that took more.
    fn open(root: &Path, id: &str) -> VResult<Writer> {
        let path = ledger_path(root, id)?;
        let mut bytes = fs::read(&path).map_err(|e| map_io(&e))?;
        let (mut report, mut entries) = read_chain(&bytes, id);
        if let Some(keep) = torn_tail(&bytes, &report) {
            let file = OpenOptions::new()
                .write(true)
                .open(&path)
                .map_err(|e| map_io(&e))?;
            file.set_len(keep as u64)
                .and_then(|()| file.sync_all())
                .map_err(|e| map_io(&e))?;
            eprintln!(
                "postapad: cut {} byte(s) of a torn last line from the history ledger",
                bytes.len() - keep
            );
            bytes.truncate(keep);
            (report, entries) = read_chain(&bytes, id);
        }
        let (Some(head), Some(last), true) = (
            report.head,
            entries.last(),
            report.chain == postapad_core::ledger::Chain::Intact,
        ) else {
            return Err(damaged());
        };
        Ok(Writer {
            id: id.to_string(),
            path,
            len: bytes.len() as u64,
            appender: Appender::after(&head),
            head_at: last.at_ms,
        })
    }

    /// Creates a new ledger holding `events` (genesis first) in one atomic file creation.
    fn create(root: &Path, id: &str, events: &[Event]) -> VResult<Writer> {
        ensure_dir_chain(root, &[POSTAPAD_DIR, LEDGER_DIR])?;
        let path = ledger_path(root, id)?;
        let mut appender = Appender::new_ledger();
        let bytes = lines(&mut appender, events)?;
        create_new_atomic(root, &path, &bytes)?;
        Ok(Writer {
            id: id.to_string(),
            path,
            len: bytes.len() as u64,
            appender,
            head_at: events.last().map_or(0, |e| e.at_ms),
        })
    }

    /// Re-reads the file when its length is not the one this writer left.
    fn refresh(&mut self, root: &Path) -> VResult<()> {
        let len = fs::metadata(&self.path).map_err(|e| map_io(&e))?.len();
        if len != self.len {
            *self = Writer::open(root, &self.id)?;
        }
        Ok(())
    }

    /// Appends `events` in one write, synced; on failure the file is cut back to its old length.
    fn append(&mut self, root: &Path, events: &[Event]) -> VResult<()> {
        if events.is_empty() {
            return Ok(());
        }
        self.refresh(root)?;
        let mut appender = self.appender.clone();
        let bytes = lines(&mut appender, events)?;
        let mut file = OpenOptions::new()
            .append(true)
            .open(&self.path)
            .map_err(|e| map_io(&e))?;
        if let Err(e) = file.write_all(&bytes).and_then(|()| file.sync_all()) {
            let _ = file.set_len(self.len);
            let _ = file.sync_all();
            return Err(map_io(&e));
        }
        self.len += bytes.len() as u64;
        self.appender = appender;
        self.head_at = events.last().map_or(self.head_at, |e| e.at_ms);
        Ok(())
    }

    fn status(&self) -> LedgerStatus {
        let head = self.appender.head().unwrap_or(Head {
            seq: 0,
            entry_hash: String::new(),
        });
        LedgerStatus::new(&self.id, true, head, self.head_at)
    }
}

/// Where to cut a ledger whose only defect is an incomplete last line: the end of its last
/// complete line. `None` for any other state (including a torn genesis line).
fn torn_tail(bytes: &[u8], report: &postapad_core::ledger::Report) -> Option<usize> {
    let torn = report
        .broken_at
        .is_some_and(|b| b.code == "incomplete-line" && b.line == report.verified);
    if !torn || report.verified == 0 || report.lines != report.verified + 1 {
        return None;
    }
    bytes.iter().rposition(|b| *b == b'\n').map(|i| i + 1)
}

/// The writer's place before a change, to cut the ledger back to when the change fails.
pub(crate) struct Mark {
    len: u64,
    appender: Appender,
    head_at: u64,
}

/// The lines of `events`, each with its LF.
fn lines(appender: &mut Appender, events: &[Event]) -> VResult<Vec<u8>> {
    let mut out = Vec::new();
    for e in events {
        let line = appender.line(e).map_err(|_| {
            VaultError::new(ErrorCode::Internal, "Could not record the revision event.")
        })?;
        out.extend_from_slice(line.as_bytes());
        out.push(b'\n');
    }
    Ok(out)
}

/// This device's ledger in this session: the one it appends to, or appended to before the
/// setting was turned off.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LedgerStatus {
    pub ledger_id: String,
    /// Revision events are appended now.
    pub enabled: bool,
    pub head: Head,
    /// Time of the head entry (device clock).
    pub head_at: u64,
    /// "Copy head receipt" line (section 5.1).
    pub receipt: String,
}

impl LedgerStatus {
    fn new(id: &str, enabled: bool, head: Head, head_at: u64) -> LedgerStatus {
        LedgerStatus {
            ledger_id: id.to_string(),
            enabled,
            receipt: receipt(id, &head, head_at),
            head,
            head_at,
        }
    }

    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "ledgerId": self.ledger_id,
            "enabled": self.enabled,
            "head": {"seq": self.head.seq, "entryHash": self.head.entry_hash},
            "headAt": self.head_at,
            "receipt": self.receipt,
        })
    }
}

/// What turning appending on did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LedgerEnableResult {
    pub status: LedgerStatus,
    /// True when a new ledger was started (genesis and backfill).
    pub created: bool,
    /// Lines appended by this call.
    pub appended: u64,
}

impl LedgerEnableResult {
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "status": self.status.to_json(),
            "created": self.created,
            "appended": self.appended,
        })
    }
}

/// The stored ledger: every line followed by LF, exactly as on disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LedgerContents {
    pub ledger_id: String,
    pub bytes: Vec<u8>,
}

impl LedgerContents {
    /// The protocol form. A ledger is printable ASCII (section 3.1); a byte that is not valid UTF-8
    /// becomes U+FFFD, which a verifier still reports as `bad-bytes` at that line.
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "ledgerId": self.ledger_id,
            "text": String::from_utf8_lossy(&self.bytes),
        })
    }
}

// ---- reading the folder ----

/// Every `.postapad/ledger/<ledgerId>.ledger` file (the id is the file name without extension).
pub fn read_ledgers(root: &Path) -> VResult<Vec<LedgerFile>> {
    let mut out = Vec::new();
    for name in ledger_dir_files(root, LEDGER_EXT)? {
        let path = safe_path(root, &[POSTAPAD_DIR, LEDGER_DIR, &name])?;
        let bytes = fs::read(&path).map_err(|e| map_io(&e))?;
        out.push(LedgerFile {
            ledger_id: name[..name.len() - LEDGER_EXT.len()].to_string(),
            bytes,
        });
    }
    Ok(out)
}

/// The head files of a vault: readable ones as receipt lines, and the ids of those that are not.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct HeadFiles {
    pub anchors: Vec<String>,
    /// File stems of head files that could not be read or are not `<seq> <entryHash>` LF.
    pub unreadable: Vec<String>,
}

/// Every `.postapad/ledger/<ledgerId>.head` file as a receipt line (section 5.2); the time is the
/// file's modification time (informational only). A head file that cannot be read, or is not
/// `<seq> <entryHash>` LF, is listed as unreadable: the verifier reports it as a problem.
pub fn head_anchors(root: &Path) -> VResult<HeadFiles> {
    let mut out = HeadFiles::default();
    for name in ledger_dir_files(root, HEAD_EXT)? {
        let id = &name[..name.len() - HEAD_EXT.len()];
        let path = safe_path(root, &[POSTAPAD_DIR, LEDGER_DIR, &name])?;
        let head = fs::read(&path)
            .ok()
            .and_then(|bytes| parse_head_file(std::str::from_utf8(&bytes).ok()?));
        match head {
            Some(h) if is_ledger_ulid(id) => {
                let at = fs::metadata(&path)
                    .and_then(|m| m.modified())
                    .map_or(0, |t| u64::try_from(system_time_ms(t)).unwrap_or(0));
                out.anchors.push(receipt(id, &h, at));
            }
            _ => out.unreadable.push(id.to_string()),
        }
    }
    Ok(out)
}

fn ledger_dir_files(root: &Path, ext: &str) -> VResult<Vec<String>> {
    let dir = safe_path(root, &[POSTAPAD_DIR, LEDGER_DIR])?;
    let items = match list_dir(&dir) {
        Ok(items) => items,
        Err(e) if e.code == ErrorCode::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    let mut names: Vec<String> = items
        .into_iter()
        .filter(|i| !i.is_dir && !i.is_link && i.name.len() > ext.len() && i.name.ends_with(ext))
        .map(|i| i.name)
        .collect();
    names.sort();
    Ok(names)
}

/// A revision present in the vault: listed in its note's `index.json` and its text on disk.
pub struct PresentRevision {
    pub note_id: String,
    pub rev_id: String,
    pub at: i64,
    pub text: Vec<u8>,
}

/// Every revision present under `.postapad/revisions/`, by note folder name order.
pub fn present_revisions(root: &Path) -> VResult<Vec<PresentRevision>> {
    let dir = safe_path(root, &[POSTAPAD_DIR, "revisions"])?;
    let mut notes = match list_dir(&dir) {
        Ok(items) => items,
        Err(e) if e.code == ErrorCode::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    notes.retain(|i| i.is_dir && !i.is_link);
    notes.sort_by(|a, b| a.name.cmp(&b.name));
    let mut out = Vec::new();
    for note in notes {
        let index = safe_path(root, &[POSTAPAD_DIR, "revisions", &note.name, "index.json"])?;
        let bytes = match fs::read(&index) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(map_io(&e)),
        };
        let unreadable =
            || VaultError::new(ErrorCode::Unavailable, "The revision list is unreadable.");
        let doc: Value = serde_json::from_slice(&bytes).map_err(|_| unreadable())?;
        let list = doc.get("revisions").and_then(Value::as_array);
        for r in list.into_iter().flatten() {
            let (Some(id), Some(at)) = (
                r.get("id").and_then(Value::as_str),
                r.get("at").and_then(Value::as_i64),
            ) else {
                return Err(unreadable());
            };
            let file = safe_path(
                root,
                &[POSTAPAD_DIR, "revisions", &note.name, &format!("{id}.md")],
            )?;
            match fs::read(&file) {
                Ok(text) => out.push(PresentRevision {
                    note_id: note.name.clone(),
                    rev_id: id.to_string(),
                    at,
                    text,
                }),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(map_io(&e)),
            }
        }
    }
    Ok(out)
}

/// Verifies every ledger of the vault at `root` against its revisions and `notes` (section 6.6).
/// `anchors` (receipts the user pasted) come first, then the vault's head files.
pub fn verify_folder(
    root: &Path,
    notes: Vec<NoteInput>,
    anchors: &[String],
    note_ids: Option<Vec<String>>,
) -> VResult<VaultReport> {
    let ledgers = read_ledgers(root)?;
    let mut all = anchors.to_vec();
    let heads = head_anchors(root)?;
    all.extend(heads.anchors);
    let revisions = present_revisions(root)?
        .into_iter()
        .map(|r| RevisionInput {
            note_id: r.note_id,
            rev_id: r.rev_id,
            text: r.text,
        })
        .collect();
    let input = VerifyInput {
        revisions: Some(revisions),
        notes: Some(notes),
        anchors: all,
        note_ids,
        unreadable_heads: heads.unreadable,
    };
    Ok(verify_vault(&ledgers, &input))
}

// ---- the writer side of FolderVault ----

/// Checks, before a revision change, that the ledger (when on) can take the lines that follow.
pub(crate) fn ready(v: &mut FolderVault) -> VResult<()> {
    let root = v.root.clone();
    match v.ledger.as_mut() {
        Some(w) => w.refresh(&root),
        None => Ok(()),
    }
}

/// The writer's place now (`None` while the setting is off).
pub(crate) fn mark(v: &FolderVault) -> Option<Mark> {
    v.ledger.as_ref().map(|w| Mark {
        len: w.len,
        appender: w.appender.clone(),
        head_at: w.head_at,
    })
}

/// Cuts the lines appended since `mark` back off (a change that was recorded failed afterwards).
/// A failed cut leaves the lines; the verifier then reports the revision as recorded but missing.
pub(crate) fn rollback(v: &mut FolderVault, mark: Option<Mark>) {
    let (Some(w), Some(m)) = (v.ledger.as_mut(), mark) else {
        return;
    };
    let cut = OpenOptions::new()
        .write(true)
        .open(&w.path)
        .and_then(|f| f.set_len(m.len).and_then(|()| f.sync_all()));
    if cut.is_ok() {
        w.len = m.len;
        w.appender = m.appender;
        w.head_at = m.head_at;
    }
}

/// Appends the lines of a revision change (no-op while the setting is off).
pub(crate) fn record(v: &mut FolderVault, events: &[Event]) -> VResult<()> {
    let root = v.root.clone();
    match v.ledger.as_mut() {
        Some(w) => w.append(&root, events),
        None => Ok(()),
    }
}

pub(crate) fn content_event(kind: Kind, note: &str, rev: &str, text: &[u8]) -> Event {
    Event::content(kind, note, rev, text, now())
}

pub(crate) fn prune_event(note: &str, rev: &str, text: &[u8]) -> Event {
    Event::prune(note, rev, &content_hash(text), now())
}

pub(crate) fn purge_event(note: &str) -> Event {
    Event::purge(note, now())
}

fn stored(root: &Path) -> VResult<Vec<StoredRevision>> {
    Ok(present_revisions(root)?
        .into_iter()
        .filter(|r| is_ledger_ulid(&r.note_id))
        .map(|r| StoredRevision {
            content_sha256: content_hash(&r.text),
            note_id: r.note_id,
            rev_id: r.rev_id,
            at: r.at,
        })
        .collect())
}

/// Turns appending on. With `ledger_id` the device continues its existing ledger (no lines are
/// written). Without it, appending that is already on stays as it is, and a ledger this session
/// turned off is continued; only a session without a ledger starts a new one: genesis, then one
/// backfill line per present revision. The ledger is never rewritten.
pub(crate) fn enable(v: &mut FolderVault, ledger_id: Option<&str>) -> VResult<LedgerEnableResult> {
    v.writable()?;
    let root = v.root.clone();
    if let (None, Some(w)) = (ledger_id, v.ledger.as_ref()) {
        return Ok(LedgerEnableResult {
            status: w.status(),
            created: false,
            appended: 0,
        });
    }
    if let Some(id) = ledger_id
        .map(str::to_string)
        .or_else(|| v.ledger_id.clone())
    {
        if !is_ledger_ulid(&id) {
            return Err(invalid_id());
        }
        let w = Writer::open(&root, &id)?;
        let status = w.status();
        v.ledger = Some(w);
        v.ledger_id = Some(id);
        return Ok(LedgerEnableResult {
            status,
            created: false,
            appended: 0,
        });
    }
    let at = now();
    let id = UlidGenerator::new(fill_random)
        .generate(at)
        .map_err(|_| VaultError::new(ErrorCode::Internal, "Could not make a ledger id."))?;
    let mut events = vec![Event::genesis(&id, at)];
    events.extend(plan_backfill(&[], &stored(&root)?, at));
    let w = Writer::create(&root, &id, &events)?;
    let status = w.status();
    v.ledger = Some(w);
    v.ledger_id = Some(id);
    Ok(LedgerEnableResult {
        status,
        created: true,
        appended: events.len() as u64,
    })
}

/// Brings the ledger up to date after the setting was off (section 4.5): backfill lines for
/// revisions it does not hold, prune and purge lines for revisions and notes that disappeared.
pub(crate) fn backfill(v: &mut FolderVault) -> VResult<LedgerEnableResult> {
    v.writable()?;
    let root = v.root.clone();
    let Some(w) = v.ledger.as_mut() else {
        return Err(not_enabled());
    };
    w.refresh(&root)?;
    let bytes = fs::read(&w.path).map_err(|e| map_io(&e))?;
    let (_, entries) = read_chain(&bytes, &w.id);
    let events = plan_backfill(&entries, &stored(&root)?, now());
    w.append(&root, &events)?;
    Ok(LedgerEnableResult {
        status: w.status(),
        created: false,
        appended: events.len() as u64,
    })
}

pub(crate) fn not_enabled() -> VaultError {
    VaultError::new(
        ErrorCode::NotFound,
        "Tamper-evident history is off for this vault.",
    )
}

/// Stops appending; the ledger file stays and the session keeps its id.
pub(crate) fn disable(v: &mut FolderVault) {
    v.ledger = None;
}

/// This session's ledger: the one appended to, or (while off) the last one, with the head of its
/// verified prefix read from the file. `None` while the session never had a ledger.
pub(crate) fn status(v: &FolderVault) -> VResult<Option<LedgerStatus>> {
    if let Some(w) = v.ledger.as_ref() {
        return Ok(Some(w.status()));
    }
    let Some(id) = v.ledger_id.as_deref() else {
        return Ok(None);
    };
    let bytes = fs::read(ledger_path(&v.root, id)?).map_err(|e| map_io(&e))?;
    let (report, entries) = read_chain(&bytes, id);
    let (Some(head), Some(last)) = (report.head, entries.last()) else {
        return Err(damaged());
    };
    Ok(Some(LedgerStatus::new(id, false, head, last.at_ms)))
}

/// The stored ledger `ledger_id`, or this session's ledger without it (`not-found` when there is
/// none). Reading never changes the file and works while appending is off.
pub(crate) fn read(v: &FolderVault, ledger_id: Option<&str>) -> VResult<LedgerContents> {
    let id = match ledger_id {
        Some(id) if is_ledger_ulid(id) => id,
        Some(_) => return Err(invalid_id()),
        None => v.ledger_id.as_deref().ok_or_else(|| {
            VaultError::new(
                ErrorCode::NotFound,
                "This device has no history ledger for this vault yet.",
            )
        })?,
    };
    let bytes = fs::read(ledger_path(&v.root, id)?).map_err(|e| map_io(&e))?;
    Ok(LedgerContents {
        ledger_id: id.to_string(),
        bytes,
    })
}

/// Verifies the vault's ledgers against its revisions and its notes outside the trash.
pub(crate) fn verify(
    v: &mut FolderVault,
    anchors: &[String],
    note_ids: Option<Vec<String>>,
) -> VResult<VaultReport> {
    let notes = v.live_note_texts()?;
    verify_folder(&v.root, notes, anchors, note_ids)
}

impl crate::read_only::ReadOnlyVault {
    /// Verifies the vault's ledgers (call [`refresh`](Self::refresh) first): `postapad ledger verify`.
    pub fn verify_ledgers(&self, anchors: &[String]) -> VResult<VaultReport> {
        let mut notes = Vec::new();
        for n in self.list() {
            let record = self.read(&n.summary.id)?;
            notes.push(NoteInput {
                note_id: n.summary.id,
                text: record.text.into_bytes(),
            });
        }
        verify_folder(self.root(), notes, anchors, None)
    }
}
