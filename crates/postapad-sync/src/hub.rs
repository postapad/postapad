//! The per-note hub (docs/SYNC.md sections 2, 5, 6, 7 and 10): the holder of the vault runs one
//! `NoteHub` per open note. Every sync, awareness and policy message goes through it; it checks
//! guest messages (role, mode, block, identity, update checks), applies them, forwards them, stamps
//! authors and tracks the identities behind each file write. Twin of `packages/sync/src/hub.ts`.
//!
//! Sans-IO: each call handles one message completely and returns everything to send, in order.
//! Nothing depends on timers or clocks, and the hub never touches storage: the runtime performs
//! the file write (`take_write` / `written`) and the state persistence (`encode_state`).

use std::collections::BTreeMap;
use std::fmt;

use serde_json::{Map, Value};
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{StateVector, TransactionMut};

use crate::doc::{
    AuthorStamp, LineageInfo, ModelError, NoteDoc, ORIGIN_EXTERNAL, ORIGIN_HUB, ORIGIN_LOCAL,
    ORIGIN_REMOTE, UpdateRefusal, check_guest_update,
};
use crate::frames::{
    AwarenessEntry, SyncFrame, SyncMessageType, decode_awareness_update, decode_frame,
    encode_awareness_frame, encode_frame,
};
use crate::guard::{Split, UpdateScan, check_state_vector, scan_update, struct_counts};
use crate::lineage::{FallbackResult, fallback_merge, next_epoch, should_compact};
use crate::policy::{
    Access, Mode, PolicyMessage, PolicyPerson, PolicyRefusal, PolicyState, Role, WriteContext,
    write_refusal,
};
use crate::rebase::{RebaseKind, plan_rebase, rebase};

/// Session-local connection handle assigned by the runtime.
pub type PeerId = u64;

/// Authenticated identity of a participant: from the session, never from a client message.
pub type Identity = AuthorStamp;

/// Every reason a hub refuses something (10.6).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefusalReason {
    Update(UpdateRefusal),
    Policy(PolicyRefusal),
    ClientIdTaken,
    TooLarge,
    RateLimited,
    Full,
    UnknownNote,
}

impl RefusalReason {
    /// The wire value (`refused` frame).
    #[must_use]
    pub fn code(self) -> &'static str {
        match self {
            RefusalReason::Update(r) => r.code(),
            RefusalReason::Policy(r) => r.code(),
            RefusalReason::ClientIdTaken => "client-id-taken",
            RefusalReason::TooLarge => "too-large",
            RefusalReason::RateLimited => "rate-limited",
            RefusalReason::Full => "full",
            RefusalReason::UnknownNote => "unknown-note",
        }
    }
}

impl fmt::Display for RefusalReason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

const MALFORMED: RefusalReason = RefusalReason::Update(UpdateRefusal::Malformed);

/// Hub limits (5.4).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HubLimits {
    /// A single update: 1 MiB.
    pub max_update_bytes: usize,
    /// The encoded document state: 8 MiB.
    pub max_doc_bytes: usize,
    /// One awareness state as JSON, in UTF-16 code units (as the TypeScript hub measures it).
    pub max_awareness_bytes: usize,
    /// Subscribers per note: 8.
    pub max_participants: usize,
    /// Content updates one connection may send between two `end_rate_window` calls. The runtime
    /// decides when a window ends (a tick, a received batch): the hub never reads a clock.
    /// `None` = unlimited.
    pub max_updates_per_window: Option<u32>,
    /// Step 1 requests one connection may send between two `end_rate_window` calls (each costs
    /// the hub an encode). `None` = unlimited.
    pub max_requests_per_window: Option<u32>,
    /// Awareness messages one connection may send per window (each costs the hub a fan-out). One
    /// over the limit is dropped, not refused: a presence state is replaced by the next one, so
    /// nothing is lost and the guest's replica is not reset. `None` = unlimited.
    pub max_awareness_per_window: Option<u32>,
    /// Awareness states one connection may hold at once (a client uses one; a second covers a
    /// reconnect that overlaps its old state).
    pub max_awareness_per_peer: usize,
    /// Distinct ids one update may name outside itself: origins, right origins and the ends of
    /// deleted ranges. The hub indexes its body once per update and resolves each id by a binary
    /// search, so an id costs little however large the note is; the cap only stops an update that
    /// names far more places than an edit does (65,536, the bound on structs and on delete ranges
    /// per update).
    pub max_refs: usize,
    /// What the ids one update names may cost in struct-list copies. An id that falls inside a
    /// struct splits it, and a split copies the rest of that client's struct list, which the
    /// update's own splits make longer. So for every client the work is the ids named in it times
    /// (the structs the hub holds for it plus those ids). A copy costs about 0.8 ns per struct on
    /// the slower (JavaScript) twin and runs three times per update (two probe copies and the
    /// document); `2^27` keeps that part of the worst accepted update near a third of a second. A
    /// note opened from a file is a few structs, so up to about 11,000 ids of it pass; a client
    /// with 100,000 structs (a long history of typing) may be named about 1,300 times in one
    /// update.
    pub max_ref_work: u64,
}

impl Default for HubLimits {
    fn default() -> Self {
        Self {
            max_update_bytes: 1024 * 1024,
            max_doc_bytes: 8 * 1024 * 1024,
            max_awareness_bytes: 16 * 1024,
            max_participants: 8,
            max_updates_per_window: None,
            max_requests_per_window: None,
            max_awareness_per_window: None,
            max_awareness_per_peer: 2,
            max_refs: 65_536,
            max_ref_work: 1 << 27,
        }
    }
}

/// How a hub is opened.
#[derive(Debug, Clone)]
pub struct HubOptions {
    /// The host's own identity, stamped on edits the host makes through `local_edit`.
    pub host: Identity,
    /// Fixed Yjs client id for the hub's first document (tests and fixtures); `None` = random.
    pub client_id: Option<u64>,
    pub limits: HubLimits,
}

/// Where an outgoing message goes. Only subscribers of the note ever receive anything.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Target {
    All,
    Peer(PeerId),
    Except(PeerId),
}

/// One message to send.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outgoing {
    /// An encoded `sync` frame (`encode_frame`).
    Sync { to: Target, frame: Vec<u8> },
    /// `varString noteId` + one y-protocols awareness update.
    Awareness { to: Target, frame: Vec<u8> },
    /// A `policy` channel message: `state`, or the `takeover-ask`, `takeover-result` and `error`
    /// of an exclusive-mode handover (10.5).
    Policy { to: Target, message: PolicyMessage },
}

/// Everything one call produced, in send order.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HubOutput {
    pub send: Vec<Outgoing>,
    /// Set when the input was refused: nothing of it was applied or forwarded.
    pub refused: Option<RefusalReason>,
    /// The materialized file changed: a write is pending (`take_write`).
    pub changed: bool,
    /// The document changed: persist the state (`encode_state`).
    pub state_changed: bool,
}

/// Kind of a revision author.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RevisionAuthorKind {
    Device,
    External,
}

/// One identity behind a file write.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevisionAuthor {
    pub kind: RevisionAuthorKind,
    pub device_id: Option<String>,
    pub name: String,
}

/// A file write the runtime must perform with the note's expected revision.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingWrite {
    pub text: String,
    /// Identities whose changes went into `text` since the previous write.
    pub authors: Vec<RevisionAuthor>,
    /// The text the hub knows to be on disk (merge base after a revision conflict).
    pub base: String,
}

/// Result of `external_change`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExternalOutcome {
    /// The file already equals the document.
    Unchanged,
    /// The document was rebased onto the file (origin `external`); the output carries the update.
    Rebased(HubOutput),
    /// The hub has a change the file does not have yet (or a write is in flight). Nothing was
    /// touched: write it (`take_write`, `written`), then report the external change again, or call
    /// `resolve_write_conflict` when the write hit a revision conflict.
    FlushFirst,
    /// The change cannot be expressed in this lineage: call `start_new_lineage` with the file.
    NewLineage,
}

/// Result of `resolve_write_conflict`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConflictOutcome {
    /// The file and the hub's text agree after all (or the hub had nothing of its own).
    Settled(HubOutput),
    /// Merged: the hub's text now holds both; write it again with the new revision.
    Merged(HubOutput),
    /// Overlapping changes: the hub keeps its text (write it again). Keep `external` as a
    /// `Conflict:` copy.
    Conflict { external: String },
}

/// Result of `resume`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResumeOutcome {
    /// Nothing unwritten, or the file already has it: report the file with `external_change`.
    External,
    /// Only the saved state is ahead of the file: the hub stays dirty and the next write stores it.
    Pending,
    /// The unwritten change and the external change were merged; the merged text is pending.
    Merged(HubOutput),
    /// The two overlap. The hub is unchanged: keep `local` as a `Conflict:` copy, then report the
    /// file with `external_change`.
    Conflict { local: String },
}

/// Errors of hub calls that cannot be expressed as a refusal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HubError {
    Model(ModelError),
    /// A change is unwritten or a write is in flight: flush first.
    Unwritten,
}

impl fmt::Display for HubError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            HubError::Model(e) => e.fmt(f),
            HubError::Unwritten => f.write_str("flush the unwritten change first"),
        }
    }
}

impl std::error::Error for HubError {}

impl From<ModelError> for HubError {
    fn from(e: ModelError) -> Self {
        HubError::Model(e)
    }
}

struct Peer {
    id: PeerId,
    identity: Identity,
    role: Role,
    subscribed: bool,
    updates: u32,
    /// Step 1 requests in the current window.
    requests: u32,
    /// Awareness messages in the current window.
    awareness: u32,
}

/// An open `takeover-request` (10.5): at most one per device and note.
struct Takeover {
    requester: PeerId,
    request_id: String,
    /// The editor that was asked.
    asked: PeerId,
}

struct AwarenessState {
    peer: PeerId,
    clock: u64,
    json: String,
}

/// `encodeStateVector` of an empty doc.
fn empty_state_vector() -> Vec<u8> {
    StateVector::default().encode_v1()
}

/// The hub of one note.
pub struct NoteHub {
    doc: NoteDoc,
    info: LineageInfo,
    limits: HubLimits,
    host: Identity,
    mode: Mode,
    blocked: bool,
    editor: Option<PeerId>,
    /// In connection order (the editor is picked in this order).
    peers: Vec<Peer>,
    /// Yjs client id → the connection that first used it in this session (5.3).
    claims: BTreeMap<u64, PeerId>,
    awareness: BTreeMap<u64, AwarenessState>,
    /// Open takeover requests, oldest first.
    takeovers: Vec<Takeover>,
    last_text: String,
    disk_text: String,
    dirty: bool,
    in_flight: bool,
    /// The text of the write in flight (`take_write`), `None` when none.
    in_flight_text: Option<String>,
    authors_since: Vec<RevisionAuthor>,
    /// Lineage id and final state vector of the previous lineage.
    previous: Option<(String, Vec<u8>)>,
}

impl fmt::Debug for NoteHub {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Never print note content.
        f.debug_struct("NoteHub")
            .field("info", &self.info)
            .field("mode", &self.mode)
            .finish_non_exhaustive()
    }
}

impl NoteHub {
    fn with_doc(doc: NoteDoc, info: LineageInfo, disk_text: String, options: &HubOptions) -> Self {
        let last_text = doc.materialize();
        Self {
            doc,
            info,
            limits: options.limits,
            host: options.host.clone(),
            mode: Mode::CoEdit,
            blocked: false,
            editor: None,
            peers: Vec::new(),
            claims: BTreeMap::new(),
            awareness: BTreeMap::new(),
            takeovers: Vec::new(),
            last_text,
            disk_text,
            dirty: false,
            in_flight: false,
            in_flight_text: None,
            authors_since: Vec::new(),
            previous: None,
        }
    }

    /// Opens a hub on a new lineage created from the stored file (3.2).
    ///
    /// # Errors
    /// `BadEpoch`; `Mismatch` when the lineage does not materialize to the file (a bug).
    pub fn open(file: &str, info: &LineageInfo, options: &HubOptions) -> Result<Self, ModelError> {
        let doc = NoteDoc::create_lineage(file, info, options.client_id)?;
        let hub = Self::with_doc(doc, info.clone(), file.to_string(), options);
        if hub.last_text != file {
            return Err(ModelError::Mismatch);
        }
        Ok(hub)
    }

    /// Opens a hub on a persisted state. `file` is what is stored in the vault now; call
    /// `external_change(file)` afterwards so the document matches it before anyone joins.
    ///
    /// # Errors
    /// Decode/apply errors; `NoLineage` when the state holds no lineage.
    pub fn from_state(state: &[u8], file: &str, options: &HubOptions) -> Result<Self, ModelError> {
        let doc = NoteDoc::from_state(state, options.client_id, ORIGIN_HUB)?;
        let info = doc.read_lineage().ok_or(ModelError::NoLineage)?;
        Ok(Self::with_doc(doc, info, file.to_string(), options))
    }

    // ---- state ----

    #[must_use]
    pub fn note_id(&self) -> &str {
        &self.info.note_id
    }

    #[must_use]
    pub fn lineage(&self) -> &LineageInfo {
        &self.info
    }

    /// The hub's document (read it; change it only through the hub).
    #[must_use]
    pub fn doc(&self) -> &NoteDoc {
        &self.doc
    }

    /// The file text the document stands for.
    #[must_use]
    pub fn text(&self) -> &str {
        &self.last_text
    }

    /// Encoded document state for persistence outside the vault.
    #[must_use]
    pub fn encode_state(&self) -> Vec<u8> {
        self.doc.encode_state_v1()
    }

    #[must_use]
    pub fn subscriber_count(&self) -> usize {
        self.peers.iter().filter(|p| p.subscribed).count()
    }

    #[must_use]
    pub fn current_mode(&self) -> Mode {
        self.mode
    }

    #[must_use]
    pub fn is_blocked(&self) -> bool {
        self.blocked
    }

    /// The editor in `exclusive` mode.
    #[must_use]
    pub fn current_editor(&self) -> Option<PeerId> {
        self.editor
    }

    fn peer(&self, id: PeerId) -> Option<&Peer> {
        self.peers.iter().find(|p| p.id == id)
    }

    fn peer_mut(&mut self, id: PeerId) -> Option<&mut Peer> {
        self.peers.iter_mut().find(|p| p.id == id)
    }

    // ---- connections ----

    /// Registers an authenticated connection. It receives nothing until it subscribes.
    pub fn connect(&mut self, peer: PeerId, identity: Identity, role: Role) {
        self.drop_peer(peer, true);
        self.peers.push(Peer {
            id: peer,
            identity,
            role,
            subscribed: false,
            updates: 0,
            requests: 0,
            awareness: 0,
        });
    }

    /// The connection ended: awareness, client id bindings and the editor role are released.
    pub fn disconnect(&mut self, peer: PeerId) -> HubOutput {
        self.drop_peer(peer, true)
    }

    // ---- policy ----

    /// Whether `peer` may write right now; the refusal reason otherwise.
    #[must_use]
    pub fn write_refusal_of(&self, peer: PeerId) -> Option<RefusalReason> {
        let Some(p) = self.peer(peer).filter(|p| p.subscribed) else {
            return Some(RefusalReason::UnknownNote);
        };
        write_refusal(WriteContext {
            role: p.role,
            mode: self.mode,
            blocked: self.blocked,
            is_editor: self.editor == Some(peer),
        })
        .map(RefusalReason::Policy)
    }

    fn access_of(&self, peer: PeerId) -> Access {
        if self.write_refusal_of(peer).is_none() {
            Access::Edit
        } else {
            Access::Read
        }
    }

    /// The effective policy for one subscriber (10.5 `state`).
    #[must_use]
    pub fn policy_state_of(&self, peer: PeerId) -> PolicyState {
        PolicyState {
            note_id: self.info.note_id.clone(),
            mode: self.mode,
            blocked: self.blocked,
            access: self.access_of(peer),
            editor: self
                .editor
                .and_then(|e| self.peer(e))
                .map(|p| p.identity.device_id.clone()),
        }
    }

    /// Changes the session mode. Entering `exclusive` picks an editor; leaving it answers every
    /// open takeover request "not granted".
    pub fn set_mode(&mut self, mode: Mode) -> HubOutput {
        self.mode = mode;
        self.editor = if mode == Mode::Exclusive {
            self.pick_editor(self.editor)
        } else {
            None
        };
        let mut out = self.policy_output();
        out.send.extend(self.settle_takeovers());
        out
    }

    /// "Block others' edits": updates from non-owners are refused and guests switch to read-only.
    pub fn set_blocked(&mut self, blocked: bool) -> HubOutput {
        self.blocked = blocked;
        // A block takes the editor's turn from a non-owner: the editor is picked again.
        if let Some(e) = self.editor
            && !self.can_edit(e)
        {
            self.editor = self.pick_editor(None);
        }
        let mut out = self.policy_output();
        out.send.extend(self.settle_takeovers());
        out
    }

    /// The authenticated role of a connection changed (a server member's role was edited). It
    /// applies to the next message; the editor is picked again when it lost write access, and every
    /// subscriber gets the effective policy again. Open takeover requests follow the new editor.
    pub fn set_role(&mut self, peer: PeerId, role: Role) -> HubOutput {
        if let Some(p) = self.peer_mut(peer) {
            p.role = role;
        }
        if let Some(e) = self.editor
            && !self.can_edit(e)
        {
            self.editor = if self.mode == Mode::Exclusive {
                self.pick_editor(None)
            } else {
                None
            };
        }
        let mut out = self.policy_output();
        out.send.extend(self.settle_takeovers());
        out
    }

    // ---- exclusive-mode handover (10.5) ----

    /// One `policy` channel message from `peer` about this note, when it is the hub's to handle:
    /// the three takeover messages. `None` for everything else: the session mode and per-note
    /// blocks are the runtime's (it checks the owner, stores them and calls `set_mode` /
    /// `set_blocked`), and the hub-to-guest messages are never accepted from a guest.
    pub fn handle_policy(&mut self, peer: PeerId, message: &PolicyMessage) -> Option<HubOutput> {
        let (PolicyMessage::TakeoverRequest {
            note_id,
            request_id,
        }
        | PolicyMessage::TakeoverAnswer {
            note_id,
            request_id,
            ..
        }
        | PolicyMessage::TakeoverCancel {
            note_id,
            request_id,
        }) = message
        else {
            return None;
        };
        if *note_id != self.info.note_id {
            // A request for another note is answered; an answer or a cancel changes nothing.
            return Some(match message {
                PolicyMessage::TakeoverRequest { .. } => {
                    policy_error(peer, note_id, "takeover-request", "unknown-note")
                }
                _ => HubOutput::default(),
            });
        }
        Some(match message {
            PolicyMessage::TakeoverAnswer { accept, .. } => {
                self.takeover_answer(peer, request_id, *accept)
            }
            PolicyMessage::TakeoverCancel { .. } => self.takeover_cancel(peer, request_id),
            _ => self.takeover_request(peer, request_id),
        })
    }

    /// `takeover-request`: `peer` asks the current editor for the note. The editor is asked
    /// (`takeover-ask`) and decides; nothing is granted without its answer. A device has at most one
    /// open request per note: a newer one replaces the older, which is answered "not granted". A
    /// re-sent request (same connection, same id) changes nothing. Refused with an `error` when
    /// `peer` is not subscribed (`unknown-note`), cannot edit (`role-viewer`) or the mode is not
    /// `exclusive` (`not-exclusive`). The requester that already is the editor is granted at once.
    pub fn takeover_request(&mut self, peer: PeerId, request_id: &str) -> HubOutput {
        const REQUEST: &str = "takeover-request";
        let note = self.info.note_id.as_str();
        let Some(p) = self.peer(peer).filter(|p| p.subscribed) else {
            return policy_error(peer, note, REQUEST, "unknown-note");
        };
        if p.role == Role::Viewer {
            return policy_error(peer, note, REQUEST, "role-viewer");
        }
        if self.mode != Mode::Exclusive {
            return policy_error(peer, note, REQUEST, "not-exclusive");
        }
        if self
            .takeovers
            .iter()
            .any(|t| t.requester == peer && t.request_id == request_id)
        {
            return HubOutput::default();
        }
        let device = p.identity.device_id.clone();
        let mut send = Vec::new();
        let (older, keep): (Vec<Takeover>, Vec<Takeover>) = std::mem::take(&mut self.takeovers)
            .into_iter()
            .partition(|t| self.device_of(t.requester) == Some(device.as_str()));
        self.takeovers = keep;
        for t in older {
            send.push(self.takeover_result(t.requester, &t.request_id, false));
            send.extend(self.withdrawn(&t));
        }
        match self.editor {
            Some(e) if e != peer => {
                let t = Takeover {
                    requester: peer,
                    request_id: request_id.to_string(),
                    asked: e,
                };
                send.extend(self.takeover_ask(&t));
                self.takeovers.push(t);
            }
            // Already the editor, or nobody holds the note: granted.
            _ => {
                self.editor = Some(peer);
                send.push(self.takeover_result(peer, request_id, true));
                send.extend(self.policy_output().send);
            }
        }
        HubOutput {
            send,
            ..HubOutput::default()
        }
    }

    /// `takeover-answer` from the editor. Only the current editor's answer to a request it was
    /// asked counts; anything else (a stale or forged answer) changes nothing. On accept the
    /// requester becomes the editor: `takeover-result` (granted), then the new `state` to every
    /// subscriber, then the other open requests are put to the new editor.
    pub fn takeover_answer(&mut self, peer: PeerId, request_id: &str, accept: bool) -> HubOutput {
        if self.editor != Some(peer) {
            return HubOutput::default();
        }
        let Some(i) = self
            .takeovers
            .iter()
            .position(|t| t.asked == peer && t.request_id == request_id)
        else {
            return HubOutput::default();
        };
        let t = self.takeovers.remove(i);
        let granted = accept && self.can_edit(t.requester);
        let mut send = vec![self.takeover_result(t.requester, &t.request_id, granted)];
        if granted {
            self.editor = Some(t.requester);
            send.extend(self.policy_output().send);
            send.extend(self.settle_takeovers());
        }
        HubOutput {
            send,
            ..HubOutput::default()
        }
    }

    /// `takeover-cancel`: the requester withdraws its open request; the editor it was put to is
    /// told (`takeover-withdrawn`).
    pub fn takeover_cancel(&mut self, peer: PeerId, request_id: &str) -> HubOutput {
        let (gone, keep): (Vec<Takeover>, Vec<Takeover>) = std::mem::take(&mut self.takeovers)
            .into_iter()
            .partition(|t| t.requester == peer && t.request_id == request_id);
        self.takeovers = keep;
        let send = gone.iter().filter_map(|t| self.withdrawn(t)).collect();
        HubOutput {
            send,
            ..HubOutput::default()
        }
    }

    /// Open takeover requests as (requester, request id), oldest first.
    #[must_use]
    pub fn open_takeovers(&self) -> Vec<(PeerId, String)> {
        self.takeovers
            .iter()
            .map(|t| (t.requester, t.request_id.clone()))
            .collect()
    }

    /// The subscribed connections, in connection order (to resolve `All` and `Except` targets).
    #[must_use]
    pub fn subscribers(&self) -> Vec<PeerId> {
        self.peers
            .iter()
            .filter(|p| p.subscribed)
            .map(|p| p.id)
            .collect()
    }

    /// Counts one step 1 request of `peer` in the window; whether it is over the limit.
    fn over_request_limit(&mut self, peer: PeerId) -> bool {
        let limit = self.limits.max_requests_per_window;
        let Some(p) = self.peer_mut(peer) else {
            return false;
        };
        p.requests = p.requests.saturating_add(1);
        limit.is_some_and(|max| p.requests > max)
    }

    /// Starts a new rate window: every connection may send updates again.
    pub fn end_rate_window(&mut self) {
        for p in &mut self.peers {
            p.updates = 0;
            p.requests = 0;
            p.awareness = 0;
        }
    }

    // ---- guest messages ----

    /// One `sync` channel frame from `peer` (10.2).
    pub fn handle_frame(&mut self, peer: PeerId, bytes: &[u8]) -> HubOutput {
        let Some(subscribed) = self.peer(peer).map(|p| p.subscribed) else {
            return self.refuse(peer, RefusalReason::UnknownNote, Vec::new());
        };
        let Some(f) = decode_frame(bytes) else {
            return self.refuse(peer, MALFORMED, Vec::new());
        };
        if f.note_id() != self.info.note_id {
            return self.refuse(peer, RefusalReason::UnknownNote, Vec::new());
        }
        match f {
            SyncFrame::Subscribe { lineage, .. } => self.subscribe(peer, &lineage),
            SyncFrame::Unsubscribe { .. } => self.drop_peer(peer, false),
            SyncFrame::Y { kind, payload, .. } => {
                if !subscribed {
                    return self.refuse(peer, RefusalReason::UnknownNote, Vec::new());
                }
                if kind == SyncMessageType::Step1 {
                    if self.over_request_limit(peer) {
                        return self.refuse(peer, RefusalReason::RateLimited, Vec::new());
                    }
                    self.answer_step1(peer, &payload)
                } else {
                    self.apply_guest_update(peer, kind, &payload)
                }
            }
            // subscribed, refused and lineage-changed only travel from the hub to guests.
            _ => self.refuse(peer, MALFORMED, Vec::new()),
        }
    }

    /// One `awareness` channel message (the update after the note id). The hub replaces `user`
    /// with the authenticated identity (5.3).
    pub fn handle_awareness(&mut self, peer: PeerId, update: &[u8]) -> HubOutput {
        let Some(identity) = self
            .peer(peer)
            .filter(|p| p.subscribed)
            .map(|p| p.identity.clone())
        else {
            return self.refuse(peer, RefusalReason::UnknownNote, Vec::new());
        };
        // Over the window's limit the message is dropped unread: the next state replaces it anyway.
        let limit = self.limits.max_awareness_per_window;
        if let Some(p) = self.peer_mut(peer) {
            p.awareness = p.awareness.saturating_add(1);
            if limit.is_some_and(|max| p.awareness > max) {
                return HubOutput::default();
            }
        }
        let Some(entries) = decode_awareness_update(update) else {
            return self.refuse(peer, MALFORMED, Vec::new());
        };
        // Validate everything before changing anything.
        let mut parsed: BTreeMap<u64, Option<Map<String, Value>>> = BTreeMap::new();
        for e in &entries {
            if !self.client_allowed(peer, &identity, e.client)
                || self
                    .awareness
                    .get(&e.client)
                    .is_some_and(|s| s.peer != peer)
            {
                return self.refuse(peer, RefusalReason::ClientIdTaken, Vec::new());
            }
            if e.json.encode_utf16().count() > self.limits.max_awareness_bytes {
                return self.refuse(peer, RefusalReason::TooLarge, Vec::new());
            }
            if e.json == "null" {
                parsed.insert(e.client, None);
                continue;
            }
            let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(&e.json) else {
                return self.refuse(peer, MALFORMED, Vec::new());
            };
            parsed.insert(e.client, Some(obj));
        }
        // A connection holds at most a couple of states: the ones it has plus the new ids it names.
        let held = self.awareness.values().filter(|s| s.peer == peer).count();
        let mut fresh: Vec<u64> = parsed
            .iter()
            .filter(|(client, state)| {
                state.is_some() && self.awareness.get(client).is_none_or(|s| s.peer != peer)
            })
            .map(|(client, _)| *client)
            .collect();
        fresh.dedup();
        if held + fresh.len() > self.limits.max_awareness_per_peer {
            return self.refuse(peer, RefusalReason::TooLarge, Vec::new());
        }
        let mut stamped: Vec<AwarenessEntry> = Vec::new();
        for e in &entries {
            if self
                .awareness
                .get(&e.client)
                .is_some_and(|s| s.clock >= e.clock)
            {
                continue;
            }
            let json = match parsed.get(&e.client).cloned().flatten() {
                None => "null".to_string(),
                Some(mut state) => {
                    let color = state
                        .get("user")
                        .and_then(|u| u.get("color"))
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    let mut user = Map::new();
                    user.insert("deviceId".into(), Value::String(identity.device_id.clone()));
                    user.insert("name".into(), Value::String(identity.name.clone()));
                    if let Some(color) = color {
                        user.insert("color".into(), Value::String(color));
                    }
                    state.insert("user".into(), Value::Object(user));
                    Value::Object(state).to_string()
                }
            };
            self.claims.entry(e.client).or_insert(peer);
            self.awareness.insert(
                e.client,
                AwarenessState {
                    peer,
                    clock: e.clock,
                    json: json.clone(),
                },
            );
            stamped.push(AwarenessEntry {
                client: e.client,
                clock: e.clock,
                json,
            });
        }
        self.awareness.retain(|_, s| s.json != "null");
        let mut send = Vec::new();
        if !stamped.is_empty() {
            send.push(Outgoing::Awareness {
                to: Target::Except(peer),
                frame: encode_awareness_frame(&self.info.note_id, &stamped),
            });
        }
        HubOutput {
            send,
            ..HubOutput::default()
        }
    }

    // ---- the host's own edits ----

    /// Runs a local edit on the hub's document (the host typing, a metadata action) as one
    /// transaction with origin `local`; the changes go to every subscriber and the file write
    /// becomes pending.
    pub fn local_edit(&mut self, edit: impl FnOnce(&NoteDoc, &mut TransactionMut)) -> HubOutput {
        let Some(update) = self.doc.transact(ORIGIN_LOCAL, edit) else {
            return HubOutput::default();
        };
        let mut send = vec![self.y_frame(SyncMessageType::Update, update, Target::All)];
        if let Some(stamp) = self.doc.stamp_author(self.doc.client_id(), &self.host) {
            send.push(self.y_frame(SyncMessageType::Update, stamp, Target::All));
        }
        let host = self.host.clone();
        HubOutput {
            send,
            refused: None,
            changed: self.note_text_change(&host),
            state_changed: true,
        }
    }

    // ---- writing the file ----

    /// The write to perform, if the file changed since the last acknowledged write. Call
    /// `written` when it succeeded, `write_failed` or `resolve_write_conflict` when it did not.
    /// While a write is in flight, the hub refuses to rebase external changes (`FlushFirst`).
    pub fn take_write(&mut self) -> Option<PendingWrite> {
        if !self.dirty || self.in_flight {
            return None;
        }
        self.dirty = false;
        self.in_flight = true;
        self.in_flight_text = Some(self.last_text.clone());
        Some(PendingWrite {
            text: self.last_text.clone(),
            authors: std::mem::take(&mut self.authors_since),
            base: self.disk_text.clone(),
        })
    }

    /// The write succeeded. A change made while it was in flight stays pending.
    pub fn written(&mut self, w: &PendingWrite) {
        self.in_flight = false;
        self.in_flight_text = None;
        self.disk_text.clone_from(&w.text);
    }

    /// The write failed for a reason other than an external edit: it is pending again.
    pub fn write_failed(&mut self, w: &PendingWrite) {
        self.in_flight = false;
        self.in_flight_text = None;
        self.dirty = true;
        for a in &w.authors {
            self.add_author(a.clone());
        }
    }

    /// The write hit a revision conflict: `file` is what is on disk now. The hub's unwritten
    /// change and the external change are merged by lines (8, the same merge as the offline
    /// fallback), never overwritten.
    pub fn resolve_write_conflict(&mut self, w: &PendingWrite, file: &str) -> ConflictOutcome {
        self.write_failed(w);
        self.disk_text = file.to_string();
        if self.last_text == file {
            self.dirty = false;
            self.authors_since.clear();
            return ConflictOutcome::Settled(HubOutput::default());
        }
        let target = match fallback_merge(&w.base, &self.last_text, file) {
            FallbackResult::Conflict(_) => {
                return ConflictOutcome::Conflict {
                    external: file.to_string(),
                };
            }
            FallbackResult::Clean(text) => text,
            FallbackResult::Unchanged => file.to_string(),
        };
        let Some(out) = self.rebase_to(&target, ORIGIN_EXTERNAL) else {
            return ConflictOutcome::Conflict {
                external: file.to_string(),
            };
        };
        self.add_author(external_author());
        if target == file {
            self.dirty = false;
            self.authors_since.clear();
            return ConflictOutcome::Settled(out);
        }
        self.dirty = true;
        ConflictOutcome::Merged(HubOutput {
            changed: true,
            ..out
        })
    }

    /// Whether the hub has a change the file does not have yet (pending or in flight).
    #[must_use]
    pub fn unwritten(&self) -> bool {
        self.dirty || self.in_flight
    }

    /// The text of the write in flight (`None` when none). Persist it with the state before the
    /// write starts: a hub that ends between its write and the next persist leaves a file equal
    /// to it, which a reopen then counts as the hub's own disk text, not an outside change (9).
    #[must_use]
    pub fn writing_text(&self) -> Option<&str> {
        self.in_flight_text.as_deref()
    }

    /// The text the hub knows to be on disk. Persist it with the state (9).
    #[must_use]
    pub fn disk_text(&self) -> &str {
        &self.disk_text
    }

    /// Settles a hub just opened with `from_state` against the file as stored now. `saved_disk`
    /// is the on-disk text the hub knew when its state was persisted (9): a state ahead of it
    /// holds changes that never reached the file. They are never dropped: they are written again
    /// (`Pending`), merged with an external change by lines like the offline fallback (8,
    /// `Merged`), or handed back to keep as a copy (`Conflict`).
    pub fn resume(&mut self, saved_disk: &str, file: &str) -> ResumeOutcome {
        let local = self.last_text.clone();
        if local == file || local == saved_disk {
            return ResumeOutcome::External;
        }
        if file == saved_disk {
            self.disk_text = saved_disk.to_string();
            self.dirty = true;
            return ResumeOutcome::Pending;
        }
        let target = match fallback_merge(saved_disk, &local, file) {
            FallbackResult::Clean(text) => text,
            FallbackResult::Conflict(_) | FallbackResult::Unchanged => {
                return ResumeOutcome::Conflict { local };
            }
        };
        let Some(out) = self.rebase_to(&target, ORIGIN_EXTERNAL) else {
            return ResumeOutcome::Conflict { local };
        };
        self.disk_text = file.to_string();
        self.add_author(external_author());
        self.dirty = target != file;
        ResumeOutcome::Merged(HubOutput {
            changed: self.dirty,
            ..out
        })
    }

    /// A text that must not be overwritten could not be kept as a copy: the hub stays dirty and
    /// remembers `base` as the disk text, so a later `resume` finds the overlap again.
    pub fn hold_unwritten(&mut self, base: &str) {
        self.in_flight = false;
        self.in_flight_text = None;
        self.dirty = true;
        self.disk_text = base.to_string();
    }

    // ---- external changes and lineages ----

    /// The stored file changed outside the session (6). An unwritten change in the hub is never
    /// overwritten: the answer is `FlushFirst` and nothing is touched.
    pub fn external_change(&mut self, file: &str) -> ExternalOutcome {
        let plan = plan_rebase(
            &self.doc.prefix0(),
            &self.doc.read_fm(),
            &self.doc.body(),
            file,
        );
        if plan == crate::rebase::RebasePlan::Same {
            // Also the echo of the hub's own write.
            self.disk_text = file.to_string();
            if !self.in_flight {
                self.dirty = false;
            }
            return ExternalOutcome::Unchanged;
        }
        if self.dirty || self.in_flight {
            return ExternalOutcome::FlushFirst;
        }
        if plan == crate::rebase::RebasePlan::NewLineage {
            return ExternalOutcome::NewLineage;
        }
        let Some(out) = self.rebase_to(file, ORIGIN_EXTERNAL) else {
            return ExternalOutcome::NewLineage;
        };
        self.disk_text = file.to_string();
        self.dirty = false;
        self.authors_since.clear();
        self.add_author(external_author());
        ExternalOutcome::Rebased(out)
    }

    /// Starts a new lineage from `file` (7.3) and tells every subscriber, who must subscribe
    /// again. `lineage` is a fresh ULID; the new document gets a random client id.
    ///
    /// # Errors
    /// `Unwritten` while a change is unwritten or a write is in flight (flush first); model
    /// errors when the file cannot become a lineage.
    pub fn start_new_lineage(&mut self, file: &str, lineage: &str) -> Result<HubOutput, HubError> {
        if self.dirty || self.in_flight {
            return Err(HubError::Unwritten);
        }
        let info = LineageInfo {
            note_id: self.info.note_id.clone(),
            lineage: lineage.to_string(),
            epoch: next_epoch(Some(self.info.epoch)),
        };
        let doc = NoteDoc::create_lineage(file, &info, None)?;
        if doc.materialize() != file {
            return Err(HubError::Model(ModelError::Mismatch));
        }
        let old_vector = self.doc.state_vector().encode_v1();
        // Every subscriber must join again: open takeover requests end "not granted".
        let mut send: Vec<Outgoing> = Vec::new();
        for t in std::mem::take(&mut self.takeovers) {
            send.push(self.takeover_result(t.requester, &t.request_id, false));
            send.extend(self.withdrawn(&t));
        }
        for p in self.peers.iter().filter(|p| p.subscribed) {
            send.push(Outgoing::Sync {
                to: Target::Peer(p.id),
                frame: encode_frame(&SyncFrame::LineageChanged {
                    note_id: info.note_id.clone(),
                    lineage: lineage.to_string(),
                    epoch: info.epoch,
                    state_vector: old_vector.clone(),
                }),
            });
        }
        self.previous = Some((self.info.lineage.clone(), old_vector));
        self.doc = doc;
        self.info = info;
        self.last_text = file.to_string();
        self.disk_text = file.to_string();
        self.authors_since.clear();
        self.claims.clear();
        self.awareness.clear();
        self.editor = None;
        for p in &mut self.peers {
            p.subscribed = false;
        }
        Ok(HubOutput {
            send,
            refused: None,
            changed: false,
            state_changed: true,
        })
    }

    /// Compaction at the end of a session (7.3): with no subscribers left and nothing unwritten, a
    /// state much larger than the file is replaced by a new lineage. Returns whether it happened.
    pub fn compact_if_idle(&mut self, lineage: &str) -> bool {
        if self.subscriber_count() > 0 || self.dirty || self.in_flight {
            return false;
        }
        if !should_compact(self.encode_state().len(), &self.last_text) {
            return false;
        }
        let text = self.last_text.clone();
        self.start_new_lineage(&text, lineage).is_ok()
    }

    // ---- internals ----

    fn y_frame(&self, kind: SyncMessageType, payload: Vec<u8>, to: Target) -> Outgoing {
        Outgoing::Sync {
            to,
            frame: encode_frame(&SyncFrame::Y {
                note_id: self.info.note_id.clone(),
                kind,
                payload,
            }),
        }
    }

    fn refuse(&self, peer: PeerId, reason: RefusalReason, extra: Vec<Outgoing>) -> HubOutput {
        let frame = encode_frame(&SyncFrame::Refused {
            note_id: self.info.note_id.clone(),
            reason: reason.code().to_string(),
        });
        let mut send = vec![Outgoing::Sync {
            to: Target::Peer(peer),
            frame,
        }];
        send.extend(extra);
        HubOutput {
            send,
            refused: Some(reason),
            changed: false,
            state_changed: false,
        }
    }

    fn add_author(&mut self, a: RevisionAuthor) {
        if !self.authors_since.contains(&a) {
            self.authors_since.push(a);
        }
    }

    /// After a change: refreshes the file text; returns whether the file changed (and records who
    /// changed it).
    fn note_text_change(&mut self, identity: &Identity) -> bool {
        let text = self.doc.materialize();
        if text == self.last_text {
            return false;
        }
        self.last_text = text;
        self.dirty = true;
        self.add_author(RevisionAuthor {
            kind: RevisionAuthorKind::Device,
            device_id: Some(identity.device_id.clone()),
            name: identity.name.clone(),
        });
        true
    }

    /// Rebases the document onto `file`; `None` when it needs a new lineage. A rebase that does
    /// not reproduce the file (a bug) still sends its update, so every replica stays equal, and
    /// answers `None`: the runtime starts a new lineage from the file.
    fn rebase_to(&mut self, file: &str, origin: &str) -> Option<HubOutput> {
        let (ok, update) = match rebase(&self.doc, file, origin) {
            Ok(r) if r.kind == RebaseKind::NewLineage => return None,
            Ok(r) => (true, r.update),
            Err(_) => (false, None),
        };
        self.last_text = self.doc.materialize();
        let send: Vec<Outgoing> = update
            .into_iter()
            .map(|u| self.y_frame(SyncMessageType::Update, u, Target::All))
            .collect();
        let out = HubOutput {
            state_changed: !send.is_empty(),
            send,
            refused: None,
            changed: false,
        };
        ok.then_some(out)
    }

    /// Whether `id` could write as the editor: the role and the block still apply.
    fn can_edit(&self, id: PeerId) -> bool {
        self.peer(id).is_some_and(|p| {
            p.subscribed
                && write_refusal(WriteContext {
                    role: p.role,
                    mode: self.mode,
                    blocked: self.blocked,
                    is_editor: true,
                })
                .is_none()
        })
    }

    fn pick_editor(&self, current: Option<PeerId>) -> Option<PeerId> {
        if let Some(c) = current
            && self.can_edit(c)
        {
            return Some(c);
        }
        self.peers
            .iter()
            .find(|p| p.role == Role::Owner && self.can_edit(p.id))
            .or_else(|| self.peers.iter().find(|p| self.can_edit(p.id)))
            .map(|p| p.id)
    }

    fn policy_output(&self) -> HubOutput {
        let send = self
            .peers
            .iter()
            .filter(|p| p.subscribed)
            .map(|p| Outgoing::Policy {
                to: Target::Peer(p.id),
                message: PolicyMessage::State(self.policy_state_of(p.id)),
            })
            .collect();
        HubOutput {
            send,
            ..HubOutput::default()
        }
    }

    fn device_of(&self, peer: PeerId) -> Option<&str> {
        self.peer(peer).map(|p| p.identity.device_id.as_str())
    }

    fn takeover_result(&self, requester: PeerId, request_id: &str, granted: bool) -> Outgoing {
        Outgoing::Policy {
            to: Target::Peer(requester),
            message: PolicyMessage::TakeoverResult {
                note_id: self.info.note_id.clone(),
                request_id: request_id.to_string(),
                granted,
            },
        }
    }

    fn takeover_ask(&self, t: &Takeover) -> Option<Outgoing> {
        let from = self.peer(t.requester)?;
        Some(Outgoing::Policy {
            to: Target::Peer(t.asked),
            message: PolicyMessage::TakeoverAsk {
                note_id: self.info.note_id.clone(),
                request_id: t.request_id.clone(),
                from: PolicyPerson {
                    device_id: from.identity.device_id.clone(),
                    name: from.identity.name.clone(),
                },
            },
        })
    }

    /// `takeover-withdrawn` to the editor `t` was put to, when it is still subscribed: the request
    /// ended, or moved on to another editor, without that editor's answer (10.5).
    fn withdrawn(&self, t: &Takeover) -> Option<Outgoing> {
        if !self.peer(t.asked).is_some_and(|p| p.subscribed) {
            return None;
        }
        Some(Outgoing::Policy {
            to: Target::Peer(t.asked),
            message: PolicyMessage::TakeoverWithdrawn {
                note_id: self.info.note_id.clone(),
                request_id: t.request_id.clone(),
            },
        })
    }

    /// After the mode, a role or the editor changed: every open request whose requester may no
    /// longer become the editor (mode not `exclusive`, no edit access) is answered "not granted";
    /// a requester that has become the editor is answered "granted" (its `state` was sent with the
    /// change); a request whose editor changed is put to the new editor. Nothing else is answered:
    /// a request never ends by itself.
    fn settle_takeovers(&mut self) -> Vec<Outgoing> {
        let mut send = Vec::new();
        for mut t in std::mem::take(&mut self.takeovers) {
            if self.mode != Mode::Exclusive || !self.can_edit(t.requester) {
                send.push(self.takeover_result(t.requester, &t.request_id, false));
                send.extend(self.withdrawn(&t));
                continue;
            }
            match self.editor {
                Some(e) if e == t.requester => {
                    send.push(self.takeover_result(t.requester, &t.request_id, true));
                    send.extend(self.withdrawn(&t));
                    continue;
                }
                Some(e) if e != t.asked => {
                    send.extend(self.withdrawn(&t));
                    t.asked = e;
                    send.extend(self.takeover_ask(&t));
                }
                // Asked already, or nobody holds the note yet: it waits.
                _ => {}
            }
            self.takeovers.push(t);
        }
        send
    }

    fn subscribe(&mut self, peer: PeerId, lineage: &str) -> HubOutput {
        if !lineage.is_empty() && lineage != self.info.lineage {
            // The guest's lineage is gone: tell it where the old one ended (when known) so it can
            // run the fallback.
            let sv = match &self.previous {
                Some((old, sv)) if old == lineage => sv.clone(),
                _ => empty_state_vector(),
            };
            return HubOutput {
                send: vec![Outgoing::Sync {
                    to: Target::Peer(peer),
                    frame: encode_frame(&SyncFrame::LineageChanged {
                        note_id: self.info.note_id.clone(),
                        lineage: self.info.lineage.clone(),
                        epoch: self.info.epoch,
                        state_vector: sv,
                    }),
                }],
                ..HubOutput::default()
            };
        }
        let already = self.peer(peer).is_some_and(|p| p.subscribed);
        if !already && self.subscriber_count() >= self.limits.max_participants {
            return self.refuse(peer, RefusalReason::Full, Vec::new());
        }
        if let Some(p) = self.peer_mut(peer) {
            p.subscribed = true;
        }
        if self.mode == Mode::Exclusive && self.editor.is_none() {
            self.editor = self.pick_editor(None);
        }
        let mut send = vec![
            Outgoing::Sync {
                to: Target::Peer(peer),
                frame: encode_frame(&SyncFrame::Subscribed {
                    note_id: self.info.note_id.clone(),
                    lineage: self.info.lineage.clone(),
                    epoch: self.info.epoch,
                    access: self.access_of(peer),
                }),
            },
            self.y_frame(
                SyncMessageType::Step1,
                self.doc.state_vector().encode_v1(),
                Target::Peer(peer),
            ),
        ];
        let states: Vec<AwarenessEntry> = self
            .awareness
            .iter()
            .map(|(client, s)| AwarenessEntry {
                client: *client,
                clock: s.clock,
                json: s.json.clone(),
            })
            .collect();
        if !states.is_empty() {
            send.push(Outgoing::Awareness {
                to: Target::Peer(peer),
                frame: encode_awareness_frame(&self.info.note_id, &states),
            });
        }
        // The editor may have changed, so everyone's effective access is sent again.
        send.extend(self.policy_output().send);
        HubOutput {
            send,
            ..HubOutput::default()
        }
    }

    fn answer_step1(&self, peer: PeerId, state_vector: &[u8]) -> HubOutput {
        // Checked first: yrs reserves memory for the entry count it reads before any entry.
        if check_state_vector(state_vector).is_err() {
            return self.refuse(peer, MALFORMED, Vec::new());
        }
        let Ok(sv) = StateVector::decode_v1(state_vector) else {
            return self.refuse(peer, MALFORMED, Vec::new());
        };
        let diff = self.doc.encode_diff_v1(&sv);
        HubOutput {
            send: vec![self.y_frame(SyncMessageType::Step2, diff, Target::Peer(peer))],
            ..HubOutput::default()
        }
    }

    /// Whether the ids an update names (`hub_refs`) are over `max_refs` or `max_ref_work`. Twin
    /// of the TypeScript check.
    fn over_ref_budget(&self, scan: &UpdateScan) -> bool {
        let refs = scan.hub_refs();
        let count: usize = refs.values().sum();
        if count > self.limits.max_refs {
            return true;
        }
        if count == 0 {
            return false;
        }
        let Ok(structs) = struct_counts(&self.doc.encode_state_v1()) else {
            return true;
        };
        let work = refs.iter().fold(0u64, |work, (client, n)| {
            let n = *n as u64;
            let held = structs.get(client).copied().unwrap_or(0);
            work.saturating_add(n.saturating_mul(held.saturating_add(n)))
        });
        work > self.limits.max_ref_work
    }

    /// A Yjs client id may be used by `peer` unless the hub or another connection owns it.
    fn client_allowed(&self, peer: PeerId, identity: &Identity, client: u64) -> bool {
        if client == self.doc.client_id() {
            return false;
        }
        if let Some(owner) = self.claims.get(&client) {
            return *owner == peer;
        }
        // A stamp from an earlier session binds the id to that device (a guest reconnecting after
        // a hub restart).
        self.doc
            .read_authors()
            .get(&client)
            .is_none_or(|stamp| stamp.device_id == identity.device_id)
    }

    fn apply_guest_update(
        &mut self,
        peer: PeerId,
        kind: SyncMessageType,
        bytes: &[u8],
    ) -> HubOutput {
        // Counted and checked before anything decodes the bytes or copies the document: a guest
        // over its rate, or one without write access, costs the hub no more than this.
        let limit = self.limits.max_updates_per_window;
        let Some(p) = self.peer_mut(peer) else {
            return HubOutput::default();
        };
        p.updates = p.updates.saturating_add(1);
        let over = limit.is_some_and(|max| p.updates > max);
        let identity = p.identity.clone();
        if over {
            return self.refuse(peer, RefusalReason::RateLimited, Vec::new());
        }
        if bytes.len() > self.limits.max_update_bytes {
            return self.refuse(peer, RefusalReason::TooLarge, Vec::new());
        }
        if let Some(why) = self.write_refusal_of(peer) {
            // A guest without write access still answers the hub's step 1 when it joins. That
            // step 2 is accepted (and ignored) only when it brings nothing the hub lacks; reading
            // it costs one scan of its own bytes, never a copy of the document. An update message
            // is refused unread.
            if kind == SyncMessageType::Step2
                && scan_update(bytes).is_ok_and(|scan| scan.adds_nothing(&self.doc))
            {
                return HubOutput::default();
            }
            return self.refuse(peer, why, Vec::new());
        }
        let Ok(scan) = scan_update(bytes) else {
            return self.refuse(peer, MALFORMED, Vec::new());
        };
        if self.over_ref_budget(&scan) {
            return self.refuse(peer, MALFORMED, Vec::new());
        }
        let state = self.doc.state_vector();
        let new_clients = scan.new_clients(&state);

        // Is there anything new? A re-sent update is accepted and ignored. An update that splits a
        // surrogate pair always brings something new, and yrs cannot integrate it, so it skips the
        // probe and is refused by the checks below.
        let Ok(split) = scan.explicit_split(&self.doc) else {
            return self.refuse(peer, MALFORMED, Vec::new());
        };
        if split != Some(Split::SurrogatePair) {
            let Ok(probe) = NoteDoc::from_state(&self.doc.encode_state_v1(), None, ORIGIN_REMOTE)
            else {
                return self.refuse(peer, MALFORMED, Vec::new());
            };
            if probe.apply_update(bytes, ORIGIN_REMOTE).is_err() {
                return self.refuse(peer, MALFORMED, Vec::new());
            }
            let pending = probe.has_pending();
            if !pending && probe.snapshot() == self.doc.snapshot() {
                return HubOutput::default();
            }
            if !pending && probe.encode_state_v1().len() > self.limits.max_doc_bytes {
                return self.refuse(peer, RefusalReason::TooLarge, Vec::new());
            }
        }

        if new_clients
            .iter()
            .any(|c| !self.client_allowed(peer, &identity, *c))
        {
            return self.refuse(peer, RefusalReason::ClientIdTaken, Vec::new());
        }
        if let Err(reason) = check_guest_update(&self.doc, bytes) {
            // An update that depends on changes the hub lacks: the guest runs the join again.
            let extra = if reason == UpdateRefusal::Incomplete {
                vec![self.y_frame(
                    SyncMessageType::Step1,
                    self.doc.state_vector().encode_v1(),
                    Target::Peer(peer),
                )]
            } else {
                Vec::new()
            };
            return self.refuse(peer, RefusalReason::Update(reason), extra);
        }

        if self.doc.apply_update(bytes, ORIGIN_REMOTE).is_err() {
            return self.refuse(peer, MALFORMED, Vec::new());
        }
        let mut send = vec![self.y_frame(
            SyncMessageType::Update,
            bytes.to_vec(),
            Target::Except(peer),
        )];
        for c in &new_clients {
            self.claims.insert(*c, peer);
        }
        for c in &new_clients {
            if let Some(stamp) = self.doc.stamp_author(*c, &identity) {
                send.push(self.y_frame(SyncMessageType::Update, stamp, Target::All));
            }
        }
        HubOutput {
            send,
            refused: None,
            changed: self.note_text_change(&identity),
            state_changed: true,
        }
    }

    /// Removes a subscription (`remove` false) or the whole connection.
    fn drop_peer(&mut self, peer: PeerId, remove: bool) -> HubOutput {
        let Some(index) = self.peers.iter().position(|p| p.id == peer) else {
            return HubOutput::default();
        };
        let mut send = Vec::new();
        let cleared: Vec<AwarenessEntry> = self
            .awareness
            .iter()
            .filter(|(_, s)| s.peer == peer)
            .map(|(client, s)| AwarenessEntry {
                client: *client,
                clock: s.clock + 1,
                json: "null".to_string(),
            })
            .collect();
        self.awareness.retain(|_, s| s.peer != peer);
        if !cleared.is_empty() {
            send.push(Outgoing::Awareness {
                to: Target::Except(peer),
                frame: encode_awareness_frame(&self.info.note_id, &cleared),
            });
        }
        self.claims.retain(|_, owner| *owner != peer);
        // Its own open requests go with it, unanswered (nobody is left to tell); the editor they
        // were put to is told.
        let (gone, keep): (Vec<Takeover>, Vec<Takeover>) = std::mem::take(&mut self.takeovers)
            .into_iter()
            .partition(|t| t.requester == peer);
        self.takeovers = keep;
        send.extend(
            gone.iter()
                .filter(|t| t.asked != peer)
                .filter_map(|t| self.withdrawn(t)),
        );
        self.peers[index].subscribed = false;
        if remove {
            self.peers.remove(index);
        }
        if self.editor == Some(peer) {
            self.editor = if self.mode == Mode::Exclusive {
                self.pick_editor(None)
            } else {
                None
            };
            send.extend(self.policy_output().send);
            send.extend(self.settle_takeovers());
        }
        HubOutput {
            send,
            ..HubOutput::default()
        }
    }
}

/// A policy request that is not allowed (10.5 `error`); `note_id` is the note the request named.
fn policy_error(peer: PeerId, note_id: &str, request: &str, reason: &str) -> HubOutput {
    HubOutput {
        send: vec![Outgoing::Policy {
            to: Target::Peer(peer),
            message: PolicyMessage::Error {
                note_id: Some(note_id.to_string()),
                request: request.to_string(),
                reason: reason.to_string(),
            },
        }],
        ..HubOutput::default()
    }
}

fn external_author() -> RevisionAuthor {
    RevisionAuthor {
        kind: RevisionAuthorKind::External,
        device_id: None,
        name: String::new(),
    }
}
