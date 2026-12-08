//! The public API of the folder vault: types, errors, events and the `Vault` trait.
//!
//! The sidecar calls only this module. Shapes follow `docs/STORAGE.md` and
//! `docs/SIDECAR.md`; every result type serializes to the JSON the protocol
//! sends (camelCase, optional fields omitted where the protocol omits them).

use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{Value, json};

/// Who caused a change: a connection id, or 0 for the watcher and host methods.
pub type Cause = u32;

/// Opaque revision token of a note (32 lowercase hex characters).
pub type Rev = String;

/// Limits reported in the handshake.
pub const MAX_NOTE_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_BLOB_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_BATCH_ITEMS: usize = 1000;
pub const MAX_READ_MANY: usize = 1000;

// ---- errors ----

/// The STORAGE.md error codes plus the two vault-level codes the protocol also uses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorCode {
    NotFound,
    AlreadyExists,
    Conflict,
    Trashed,
    NotTrashed,
    InvalidInput,
    NotEmpty,
    ReadOnly,
    Unsupported,
    QuotaExceeded,
    Unavailable,
    Cancelled,
    Internal,
}

impl ErrorCode {
    /// The wire string.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            ErrorCode::NotFound => "not-found",
            ErrorCode::AlreadyExists => "already-exists",
            ErrorCode::Conflict => "conflict",
            ErrorCode::Trashed => "trashed",
            ErrorCode::NotTrashed => "not-trashed",
            ErrorCode::InvalidInput => "invalid-input",
            ErrorCode::NotEmpty => "not-empty",
            ErrorCode::ReadOnly => "read-only",
            ErrorCode::Unsupported => "unsupported",
            ErrorCode::QuotaExceeded => "quota-exceeded",
            ErrorCode::Unavailable => "unavailable",
            ErrorCode::Cancelled => "cancelled",
            ErrorCode::Internal => "internal",
        }
    }
}

/// Optional diagnostic hint (the protocol's `detail`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Detail {
    Locked,
    DiskFull,
    Permission,
    VaultMissing,
    NameTooLong,
    PathTooLong,
    NoteTooLarge,
    Io,
}

impl Detail {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Detail::Locked => "locked",
            Detail::DiskFull => "disk-full",
            Detail::Permission => "permission",
            Detail::VaultMissing => "vault-missing",
            Detail::NameTooLong => "name-too-long",
            Detail::PathTooLong => "path-too-long",
            Detail::NoteTooLarge => "note-too-large",
            Detail::Io => "io",
        }
    }
}

/// A failed vault call. `message` is plain English and never contains note text, names or paths.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultError {
    pub code: ErrorCode,
    pub message: &'static str,
    /// Set for `conflict`: the stored rev (`Some(None)` = the note or file no longer exists).
    pub current_rev: Option<Option<Rev>>,
    pub detail: Option<Detail>,
}

impl VaultError {
    #[must_use]
    pub fn new(code: ErrorCode, message: &'static str) -> Self {
        VaultError {
            code,
            message,
            current_rev: None,
            detail: None,
        }
    }

    #[must_use]
    pub fn with_detail(mut self, detail: Detail) -> Self {
        self.detail = Some(detail);
        self
    }

    #[must_use]
    pub fn conflict(current: Option<Rev>) -> Self {
        VaultError {
            code: ErrorCode::Conflict,
            message: "The stored state differs from the expected revision.",
            current_rev: Some(current),
            detail: None,
        }
    }
}

impl fmt::Display for VaultError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code.as_str(), self.message)
    }
}

impl std::error::Error for VaultError {}

pub type VResult<T> = Result<T, VaultError>;

// ---- events ----

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoteChange {
    Created,
    Updated,
    Moved,
    Trashed,
    Restored,
    Purged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupChange {
    Created,
    Deleted,
    Renamed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlobChange {
    Put,
    Trashed,
    Restored,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VaultFileChange {
    Written,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RevisionChange {
    Saved,
    Pruned,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForeignChange {
    Changed,
}

/// A storage event without `origin` (the client derives it from the cause).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WireEvent {
    Note {
        change: NoteChange,
        id: String,
        rev: Option<Rev>,
    },
    Group {
        change: GroupChange,
        path: String,
        from: Option<String>,
    },
    Blob {
        change: BlobChange,
        note_id: String,
        name: String,
    },
    VaultFile {
        change: VaultFileChange,
        name: String,
        rev: Rev,
    },
    Revision {
        change: RevisionChange,
        note_id: String,
        revision_ids: Vec<String>,
    },
    Reset,
    Foreign {
        change: ForeignChange,
    },
}

/// Collects the events of one operation in order. The dispatcher writes them (each with its
/// cause) before the response of the request.
#[derive(Debug, Default)]
pub struct Events {
    cause: Cause,
    list: Vec<(Cause, WireEvent)>,
}

impl Events {
    #[must_use]
    pub fn new(cause: Cause) -> Self {
        Events {
            cause,
            list: Vec::new(),
        }
    }

    /// An event caused by the request this collector belongs to.
    pub fn push(&mut self, event: WireEvent) {
        self.list.push((self.cause, event));
    }

    /// An event about a change made by someone else that the operation noticed on the way
    /// (cause 0, delivered as external).
    pub fn push_external(&mut self, event: WireEvent) {
        self.list.push((0, event));
    }

    /// Takes the collected `(cause, event)` pairs in order.
    pub fn drain(&mut self) -> Vec<(Cause, WireEvent)> {
        std::mem::take(&mut self.list)
    }

    #[must_use]
    pub fn as_slice(&self) -> &[(Cause, WireEvent)] {
        &self.list
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.list.is_empty()
    }
}

/// Cooperative cancellation of a long read-only call.
#[derive(Debug, Clone, Default)]
pub struct CancelFlag(Arc<AtomicBool>);

impl CancelFlag {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    #[must_use]
    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

// ---- data types ----

/// `StorageCapabilities` plus the protocol-only flags.
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(clippy::struct_excessive_bools)] // one bool per wire capability flag
pub struct Capabilities {
    pub kind: &'static str,
    pub persistent: bool,
    pub folders: bool,
    pub file_names: bool,
    pub blobs: bool,
    pub external_changes: bool,
    pub vault_files: bool,
    pub revisions: bool,
    pub text_search: bool,
    pub foreign_files: bool,
    /// `saveRevision`/`restoreRevision` take `authors` (protocol-only flag).
    pub revision_authors: bool,
    /// `saveRevision` takes `reason: "before-ai"` (protocol-only flag).
    pub revision_before_ai: bool,
    /// Tamper-evident history (`ledger*` methods, docs/LEDGER.md).
    pub ledger: bool,
    /// `readLedger` (protocol-only flag; needs `ledger`).
    pub ledger_read: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Limits {
    pub max_frame_bytes: usize,
    pub max_note_bytes: usize,
    pub max_blob_bytes: usize,
    pub max_batch_items: usize,
    pub max_read_many: usize,
    pub max_in_flight_per_conn: usize,
}

impl Limits {
    #[must_use]
    pub fn standard() -> Self {
        Limits {
            max_frame_bytes: 64 * 1024 * 1024,
            max_note_bytes: MAX_NOTE_BYTES,
            max_blob_bytes: MAX_BLOB_BYTES,
            max_batch_items: MAX_BATCH_ITEMS,
            max_read_many: MAX_READ_MANY,
            max_in_flight_per_conn: 256,
        }
    }
}

/// What the handshake reports about the open vault.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultInfo {
    pub id: String,
    /// The folder's own name, never a path.
    pub name: String,
    pub read_only: bool,
    pub capabilities: Capabilities,
    pub limits: Limits,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ListScope {
    Notes,
    Trash,
}

/// `NoteSummary` of STORAGE.md.
#[derive(Debug, Clone, PartialEq)]
pub struct NoteSummary {
    pub id: String,
    pub rev: Rev,
    pub group: String,
    /// Vault-relative path of the note's file (a trashed note: its place under `.postapad/trash`).
    pub path: String,
    pub size: u64,
    pub modified_at: i64,
    pub trashed_at: Option<i64>,
    /// `none`, `valid` or `invalid`.
    pub frontmatter: &'static str,
    /// The valid known metadata as the TypeScript `KnownMetadata` object.
    pub metadata: Value,
    pub text_id: Option<String>,
    /// `invalid-utf8`, `unsupported-version` or null.
    pub read_only: Option<&'static str>,
    pub title: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct NoteRecord {
    pub summary: NoteSummary,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateItem {
    pub text: String,
    pub group: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct GroupTrashResult {
    pub trashed_at: Option<i64>,
    pub notes: Vec<NoteSummary>,
    /// The removed groups in descending UTF-16 order. A folder that still holds other files stays and is not listed.
    pub groups: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobInfo {
    pub name: String,
    pub size: u64,
    pub media_type: String,
    pub modified_at: i64,
    pub trashed_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultFileRecord {
    pub name: String,
    pub text: String,
    pub rev: Rev,
    pub size: u64,
    pub modified_at: i64,
    pub read_only: Option<&'static str>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SaveReason {
    Auto,
    Manual,
    BeforeAi,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RetentionPolicy {
    pub keep_all_days: u32,
    pub daily_days: u32,
    pub cap: u32,
}

/// At most this many authors per revision (twin of `MAX_REVISION_AUTHORS` in `@postapad/core`).
pub const MAX_REVISION_AUTHORS: usize = 64;
/// Longest author name in UTF-8 bytes (`MAX_AUTHOR_NAME_BYTES`).
pub const MAX_AUTHOR_NAME_BYTES: usize = 256;
/// Longest author device id in UTF-8 bytes (`MAX_AUTHOR_DEVICE_ID_BYTES`).
pub const MAX_AUTHOR_DEVICE_ID_BYTES: usize = 128;

/// `RevisionAuthorKind` of `@postapad/core`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthorKind {
    Device,
    External,
    Server,
}

impl AuthorKind {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Device => "device",
            Self::External => "external",
            Self::Server => "server",
        }
    }

    #[must_use]
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "device" => Some(Self::Device),
            "external" => Some(Self::External),
            "server" => Some(Self::Server),
            _ => None,
        }
    }
}

/// One author of a revision (`RevisionAuthor`): stored with the revision only, never in the note.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevisionAuthor {
    pub kind: AuthorKind,
    pub device_id: Option<String>,
    /// The display name at save time (may be empty).
    pub name: String,
}

impl RevisionAuthor {
    /// Whether the author is within the limits `revisionAuthorsProblem` checks.
    #[must_use]
    pub fn is_valid(&self) -> bool {
        self.name.len() <= MAX_AUTHOR_NAME_BYTES
            && self
                .device_id
                .as_ref()
                .is_none_or(|d| !d.is_empty() && d.len() <= MAX_AUTHOR_DEVICE_ID_BYTES)
    }

    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({"kind": self.kind.as_str(), "deviceId": opt(self.device_id.clone()), "name": self.name})
    }

    /// An author as stored or sent: exactly `kind`, `deviceId` and `name`, within the limits.
    #[must_use]
    pub fn from_json(v: &Value) -> Option<Self> {
        let o = v.as_object()?;
        if o.len() != 3 {
            return None;
        }
        let device_id = match o.get("deviceId")? {
            Value::Null => None,
            Value::String(s) => Some(s.clone()),
            _ => return None,
        };
        let author = Self {
            kind: AuthorKind::parse(o.get("kind")?.as_str()?)?,
            device_id,
            name: o.get("name")?.as_str()?.to_string(),
        };
        author.is_valid().then_some(author)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevisionInfo {
    pub id: String,
    pub note_id: String,
    pub at: i64,
    pub note_rev: Rev,
    pub size: u64,
    pub reason: String,
    pub restored_from: Option<String>,
    /// Empty: unknown (none given, or written before authors existed); omitted from JSON then.
    pub authors: Vec<RevisionAuthor>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevisionRecord {
    pub info: RevisionInfo,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PruneRecord {
    pub at: i64,
    pub count: u64,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevisionHistory {
    pub revisions: Vec<RevisionInfo>,
    pub pruned: Vec<PruneRecord>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SaveRevisionResult {
    pub revision: RevisionInfo,
    pub created: bool,
    pub pruned: Vec<RevisionInfo>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RestoreRevisionResult {
    pub summary: NoteSummary,
    pub changed: bool,
    pub before: Option<RevisionInfo>,
    pub restored: Option<RevisionInfo>,
    pub pruned: Vec<RevisionInfo>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForeignReason {
    NoFrontmatter,
    NoId,
    InvalidId,
    InvalidFrontmatter,
    DuplicateId,
    InvalidLocation,
    TooLarge,
}

/// A `.md` file the vault shows but that is not a note.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForeignFile {
    pub path: String,
    pub reason: ForeignReason,
    pub text_id: Option<String>,
    pub size: u64,
    pub modified_at: i64,
    pub title: Option<String>,
    pub rev: Rev,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForeignRecord {
    pub path: String,
    pub text: String,
    pub rev: Rev,
    pub size: u64,
    pub modified_at: i64,
    pub read_only: Option<&'static str>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifyProblem {
    pub path: Option<String>,
    pub kind: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifyReport {
    pub checked: u64,
    pub problems: Vec<VerifyProblem>,
    pub changed_during_check: bool,
}

/// What a watcher batch covers. Paths are vault-relative; `Full` rescans everything.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReconcileScope {
    Paths(Vec<String>),
    Full,
}

// ---- JSON form (what the protocol sends) ----

fn opt<T: Into<Value>>(v: Option<T>) -> Value {
    v.map_or(Value::Null, Into::into)
}

impl Capabilities {
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "kind": self.kind, "persistent": self.persistent, "folders": self.folders,
            "fileNames": self.file_names, "blobs": self.blobs, "externalChanges": self.external_changes,
            "vaultFiles": self.vault_files, "revisions": self.revisions, "textSearch": self.text_search,
            "foreignFiles": self.foreign_files, "revisionAuthors": self.revision_authors,
            "revisionBeforeAi": self.revision_before_ai, "ledger": self.ledger,
            "ledgerRead": self.ledger_read,
        })
    }
}

impl Limits {
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "maxFrameBytes": self.max_frame_bytes, "maxNoteBytes": self.max_note_bytes,
            "maxBlobBytes": self.max_blob_bytes, "maxBatchItems": self.max_batch_items,
            "maxReadMany": self.max_read_many, "maxInFlightPerConn": self.max_in_flight_per_conn,
        })
    }
}

impl VaultInfo {
    /// The `vault` object of the handshake result.
    #[must_use]
    pub fn vault_json(&self) -> Value {
        json!({"id": self.id, "name": self.name, "readOnly": self.read_only})
    }
}

impl NoteSummary {
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id, "rev": self.rev, "group": self.group, "path": self.path, "size": self.size,
            "modifiedAt": self.modified_at, "trashedAt": opt(self.trashed_at),
            "frontmatter": self.frontmatter, "metadata": self.metadata, "textId": opt(self.text_id.clone()),
            "readOnly": opt(self.read_only), "title": opt(self.title.clone()),
        })
    }
}

impl NoteRecord {
    #[must_use]
    pub fn to_json(&self) -> Value {
        let mut v = self.summary.to_json();
        v["text"] = Value::from(self.text.clone());
        v
    }
}

impl GroupTrashResult {
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "trashedAt": opt(self.trashed_at),
            "notes": self.notes.iter().map(NoteSummary::to_json).collect::<Vec<_>>(),
            "groups": self.groups,
        })
    }
}

impl BlobInfo {
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "name": self.name, "size": self.size, "type": self.media_type,
            "modifiedAt": self.modified_at, "trashedAt": opt(self.trashed_at),
        })
    }
}

impl VaultFileRecord {
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "name": self.name, "text": self.text, "rev": self.rev, "size": self.size,
            "modifiedAt": self.modified_at, "readOnly": opt(self.read_only),
        })
    }
}

impl RevisionInfo {
    #[must_use]
    pub fn to_json(&self) -> Value {
        let mut v = json!({
            "id": self.id, "noteId": self.note_id, "at": self.at, "noteRev": self.note_rev,
            "size": self.size, "reason": self.reason, "restoredFrom": opt(self.restored_from.clone()),
        });
        if !self.authors.is_empty()
            && let Value::Object(o) = &mut v
        {
            o.insert(
                "authors".into(),
                self.authors.iter().map(RevisionAuthor::to_json).collect(),
            );
        }
        v
    }
}

impl RevisionRecord {
    #[must_use]
    pub fn to_json(&self) -> Value {
        let mut v = self.info.to_json();
        v["text"] = Value::from(self.text.clone());
        v
    }
}

impl RevisionHistory {
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "revisions": self.revisions.iter().map(RevisionInfo::to_json).collect::<Vec<_>>(),
            "pruned": self.pruned.iter()
                .map(|p| json!({"at": p.at, "count": p.count, "size": p.size})).collect::<Vec<_>>(),
        })
    }
}

impl SaveRevisionResult {
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "revision": self.revision.to_json(), "created": self.created,
            "pruned": self.pruned.iter().map(RevisionInfo::to_json).collect::<Vec<_>>(),
        })
    }
}

impl RestoreRevisionResult {
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "summary": self.summary.to_json(), "changed": self.changed,
            "before": self.before.as_ref().map_or(Value::Null, RevisionInfo::to_json),
            "restored": self.restored.as_ref().map_or(Value::Null, RevisionInfo::to_json),
            "pruned": self.pruned.iter().map(RevisionInfo::to_json).collect::<Vec<_>>(),
        })
    }
}

impl ForeignReason {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            ForeignReason::NoFrontmatter => "no-frontmatter",
            ForeignReason::NoId => "no-id",
            ForeignReason::InvalidId => "invalid-id",
            ForeignReason::InvalidFrontmatter => "invalid-frontmatter",
            ForeignReason::DuplicateId => "duplicate-id",
            ForeignReason::InvalidLocation => "invalid-location",
            ForeignReason::TooLarge => "too-large",
        }
    }
}

impl ForeignFile {
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "path": self.path, "reason": self.reason.as_str(), "textId": opt(self.text_id.clone()),
            "size": self.size, "modifiedAt": self.modified_at, "title": opt(self.title.clone()),
            "rev": self.rev,
        })
    }
}

impl ForeignRecord {
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "path": self.path, "text": self.text, "rev": self.rev, "size": self.size,
            "modifiedAt": self.modified_at, "readOnly": opt(self.read_only),
        })
    }
}

impl VerifyReport {
    #[must_use]
    pub fn to_json(&self) -> Value {
        json!({
            "checked": self.checked,
            "problems": self.problems.iter()
                .map(|p| json!({"path": opt(p.path.clone()), "kind": p.kind, "message": p.message}))
                .collect::<Vec<_>>(),
            "changedDuringCheck": self.changed_during_check,
        })
    }
}

impl WireEvent {
    /// The `event` object of an `evt` frame.
    #[must_use]
    pub fn to_json(&self) -> Value {
        match self {
            WireEvent::Note { change, id, rev } => {
                json!({"kind": "note", "change": change.as_str(), "id": id, "rev": opt(rev.clone())})
            }
            WireEvent::Group { change, path, from } => {
                let mut v = json!({"kind": "group", "change": change.as_str(), "path": path});
                if let Some(f) = from {
                    v["from"] = Value::from(f.clone());
                }
                v
            }
            WireEvent::Blob {
                change,
                note_id,
                name,
            } => {
                json!({"kind": "blob", "change": change.as_str(), "noteId": note_id, "name": name})
            }
            WireEvent::VaultFile { name, rev, .. } => {
                json!({"kind": "vault-file", "change": "written", "name": name, "rev": rev})
            }
            WireEvent::Revision {
                change,
                note_id,
                revision_ids,
            } => json!({
                "kind": "revision", "change": change.as_str(), "noteId": note_id, "revisionIds": revision_ids,
            }),
            WireEvent::Reset => json!({"kind": "reset"}),
            WireEvent::Foreign { .. } => json!({"kind": "foreign", "change": "changed"}),
        }
    }
}

impl NoteChange {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            NoteChange::Created => "created",
            NoteChange::Updated => "updated",
            NoteChange::Moved => "moved",
            NoteChange::Trashed => "trashed",
            NoteChange::Restored => "restored",
            NoteChange::Purged => "purged",
        }
    }
}

impl GroupChange {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            GroupChange::Created => "created",
            GroupChange::Deleted => "deleted",
            GroupChange::Renamed => "renamed",
        }
    }
}

impl BlobChange {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            BlobChange::Put => "put",
            BlobChange::Trashed => "trashed",
            BlobChange::Restored => "restored",
        }
    }
}

impl RevisionChange {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            RevisionChange::Saved => "saved",
            RevisionChange::Pruned => "pruned",
        }
    }
}

// ---- the trait ----

/// Called only from the single writer thread (`&mut self`), so every method sees all earlier changes.
///
/// The dispatcher must flush `Events` after every call, also after a failed one: a call that
/// noticed an external change before failing (for example a `conflict`) has pushed those events.
pub trait Vault {
    fn info(&self) -> &VaultInfo;

    fn list(&mut self, scope: ListScope) -> VResult<Vec<NoteSummary>>;
    fn read(&mut self, id: &str) -> VResult<NoteRecord>;
    fn read_many(&mut self, ids: &[String]) -> VResult<Vec<Option<NoteRecord>>>;
    fn create(&mut self, ev: &mut Events, text: &str, group: &str) -> VResult<NoteSummary>;
    /// `progress(handled, total, ev)` is called after each chunk; the dispatcher flushes `ev`
    /// then writes a progress frame.
    fn create_many(
        &mut self,
        ev: &mut Events,
        items: &[CreateItem],
        chunk: usize,
        progress: &mut dyn FnMut(usize, usize, &mut Events),
    ) -> VResult<Vec<Result<NoteSummary, VaultError>>>;
    fn write(
        &mut self,
        ev: &mut Events,
        id: &str,
        text: &str,
        expected: &Rev,
    ) -> VResult<NoteSummary>;
    fn move_note(
        &mut self,
        ev: &mut Events,
        id: &str,
        group: &str,
        expected: Option<&Rev>,
    ) -> VResult<NoteSummary>;
    fn trash(&mut self, ev: &mut Events, id: &str, expected: Option<&Rev>) -> VResult<NoteSummary>;
    fn restore(
        &mut self,
        ev: &mut Events,
        id: &str,
        expected: Option<&Rev>,
    ) -> VResult<NoteSummary>;
    fn purge(&mut self, ev: &mut Events, id: &str, expected: Option<&Rev>) -> VResult<()>;

    fn list_groups(&mut self) -> VResult<Vec<String>>;
    fn create_group(&mut self, ev: &mut Events, path: &str) -> VResult<()>;
    fn rename_group(&mut self, ev: &mut Events, from: &str, to: &str) -> VResult<()>;
    fn delete_group(&mut self, ev: &mut Events, path: &str) -> VResult<()>;
    fn trash_group(&mut self, ev: &mut Events, path: &str) -> VResult<GroupTrashResult>;

    fn put_blob(
        &mut self,
        ev: &mut Events,
        note: &str,
        name: &str,
        bytes: &[u8],
        media_type: &str,
    ) -> VResult<BlobInfo>;
    fn get_blob(&mut self, note: &str, name: &str) -> VResult<Vec<u8>>;
    fn list_blobs(&mut self, note: &str, include_trashed: bool) -> VResult<Vec<BlobInfo>>;
    /// Every attachment of every note (notes in the trash too) in one call, as `(note id, info)` sorted by note id,
    /// then name. Notes without attachments do not appear.
    fn list_all_blobs(&mut self, include_trashed: bool) -> VResult<Vec<(String, BlobInfo)>>;
    fn trash_blob(&mut self, ev: &mut Events, note: &str, name: &str) -> VResult<BlobInfo>;
    fn restore_blob(&mut self, ev: &mut Events, note: &str, name: &str) -> VResult<BlobInfo>;

    fn read_vault_file(&mut self, name: &str) -> VResult<VaultFileRecord>;
    fn write_vault_file(
        &mut self,
        ev: &mut Events,
        name: &str,
        text: &str,
        expected: Option<&Rev>,
    ) -> VResult<VaultFileRecord>;
    /// Every vault file directly in the folder `dir` (`skills`), sorted by name; a missing folder is empty.
    fn list_vault_files(&mut self, dir: &str) -> VResult<Vec<VaultFileRecord>>;
    /// Moves a folder vault file to the vault's trash; `expected` must be its current rev.
    fn trash_vault_file(
        &mut self,
        ev: &mut Events,
        name: &str,
        expected: &Rev,
    ) -> VResult<VaultFileRecord>;

    fn list_revisions(&mut self, note: &str) -> VResult<RevisionHistory>;
    fn read_revision(&mut self, note: &str, revision: &str) -> VResult<RevisionRecord>;
    fn save_revision(
        &mut self,
        ev: &mut Events,
        note: &str,
        reason: SaveReason,
        retention: Option<&RetentionPolicy>,
        authors: &[RevisionAuthor],
    ) -> VResult<SaveRevisionResult>;
    fn restore_revision(
        &mut self,
        ev: &mut Events,
        note: &str,
        revision: &str,
        expected: &Rev,
        retention: Option<&RetentionPolicy>,
        authors: &[RevisionAuthor],
    ) -> VResult<RestoreRevisionResult>;

    /// This device's ledger in this session (appending on or off), `None` while the session never
    /// had one.
    fn ledger_status(&mut self) -> VResult<Option<crate::ledger::LedgerStatus>> {
        Err(ledger_unsupported())
    }
    /// Turns ledger appending on: continues `ledger_id`, or without it the session's ledger, or
    /// starts a new ledger (genesis and backfill) when the session has none.
    fn ledger_enable(
        &mut self,
        ledger_id: Option<&str>,
    ) -> VResult<crate::ledger::LedgerEnableResult> {
        let _ = ledger_id;
        Err(ledger_unsupported())
    }
    /// Stops appending; the ledger file stays.
    fn ledger_disable(&mut self) -> VResult<()> {
        Err(ledger_unsupported())
    }
    /// The stored ledger `ledger_id`, or this session's ledger when it is `None`.
    fn ledger_read(&mut self, ledger_id: Option<&str>) -> VResult<crate::ledger::LedgerContents> {
        let _ = ledger_id;
        Err(ledger_unsupported())
    }
    /// Records revisions and removals that happened while appending was off.
    fn ledger_backfill(&mut self) -> VResult<crate::ledger::LedgerEnableResult> {
        Err(ledger_unsupported())
    }
    /// Verifies every ledger of the vault (`verifyVault`), with the receipts the user gave.
    fn ledger_verify(
        &mut self,
        anchors: &[String],
        note_ids: Option<Vec<String>>,
    ) -> VResult<postapad_core::ledger::VaultReport> {
        let _ = (anchors, note_ids);
        Err(ledger_unsupported())
    }

    fn list_foreign(&mut self, cancel: &CancelFlag) -> VResult<Vec<ForeignFile>>;
    fn read_foreign(&mut self, path: &str) -> VResult<ForeignRecord>;
    fn adopt_foreign(
        &mut self,
        ev: &mut Events,
        path: &str,
        text: &str,
        expected: &Rev,
    ) -> VResult<NoteSummary>;
    /// Vault-relative path and trash state of a note's file.
    fn locate(&mut self, id: &str) -> VResult<(String, bool)>;
    /// The note id of the file at a vault-relative path.
    fn resolve(&mut self, path: &str) -> VResult<Option<String>>;

    /// Watcher batch: compare these paths (or everything, on overflow) with the cache and emit
    /// the differences as external events.
    fn reconcile(&mut self, ev: &mut Events, scope: ReconcileScope) -> VResult<()>;

    /// A read-only handle for work that runs off the writer thread.
    fn snapshot(&self) -> Box<dyn VaultSnapshot>;
}

fn ledger_unsupported() -> VaultError {
    VaultError::new(
        ErrorCode::Unsupported,
        "This vault keeps no tamper-evident history.",
    )
}

/// Read-only work that runs off the writer thread.
pub trait VaultSnapshot: Send {
    fn verify(
        &self,
        cancel: &CancelFlag,
        progress: &mut dyn FnMut(u64, u64),
    ) -> VResult<VerifyReport>;
    /// `None` = no prefilter, search everything.
    fn search_candidates(&self, text: &str, cancel: &CancelFlag) -> VResult<Option<Vec<String>>>;
}
