//! One thread per open vault: the vault's only writer. It runs the storage calls of every session
//! bound to the vault (`rpc`) in arrival order and one live-sync hub per open note (`sync`,
//! `awareness`, `policy`), and writes the hubs' text back through the vault.
//!
//! Order comes from one queue, never from timing (`docs/SYNC.md` 5.1): the thread takes every queued
//! message, then writes the hubs' pending text once (coalesced), then waits for the next message.
//! A storage call first writes every pending hub change (flush first), so it sees and checks against
//! the latest text; a note changed by a storage call is rebased into its hub afterwards.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use postapad_core::content::display_title;
use postapad_core::format::{
    EditOptions, MetaValue, NoteKey, Patch, UlidGenerator, create_note_text, parse_note,
    update_metadata,
};
use postapad_sidecar::params::{CreateParams, IdParams, WriteParams};
use postapad_sidecar::protocol::Limits as SidecarLimits;
use postapad_sidecar::{Engine, HelloInfo, Params, VaultEngine, WireError, WireEvent};
use postapad_sync::doc::LineageInfo;
use postapad_sync::frames::{SyncFrame, decode_frame, encode_frame, split_awareness_frame};
use postapad_sync::hub::{
    ConflictOutcome, ExternalOutcome, HubLimits, HubOptions, HubOutput, Identity, NoteHub,
    Outgoing, PeerId, ResumeOutcome, Target,
};
use postapad_sync::lineage::{next_epoch, ydoc_file_name};
use postapad_sync::policy::{Mode as SyncMode, PolicyMessage, Role as SyncRole};
use postapad_vault::FolderVault;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::rpc::{self, code};
use super::{Shared, wall_ms};
use crate::data::{self, is_valid_note_id};
use crate::members::{Action, Role};
use crate::policy::{Mode, PolicyStore, VaultPolicy};
use crate::{Error, Result};

/// The vault's storage as the vault thread uses it: the server's own folder vault, or (the desktop's
/// embedded server) the desktop's single writer, so the vault keeps one writer either way.
pub trait VaultIo: Send {
    fn hello_info(&self) -> HelloInfo;
    /// Runs one storage call; the result and the events it caused, each with its cause (`conn`, or
    /// `0` for a change it only noticed).
    fn call_direct(
        &mut self,
        conn: u32,
        params: Params,
    ) -> (std::result::Result<Value, WireError>, Vec<(u32, WireEvent)>);
}

impl VaultIo for VaultEngine<FolderVault> {
    fn hello_info(&self) -> HelloInfo {
        Engine::hello_info(self)
    }

    fn call_direct(
        &mut self,
        conn: u32,
        params: Params,
    ) -> (std::result::Result<Value, WireError>, Vec<(u32, WireEvent)>) {
        VaultEngine::call_direct(self, conn, params)
    }
}

/// A message from the vault thread to one session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Out {
    /// A whole `rpc` message (the session splits it into fragments).
    Rpc(Vec<u8>),
    Sync(Vec<u8>),
    Awareness(Vec<u8>),
    Policy(Vec<u8>),
}

pub(crate) type OutTx = mpsc::UnboundedSender<Out>;
pub(crate) type VaultTx = mpsc::UnboundedSender<VaultMsg>;

/// Who joins a vault.
pub(crate) struct Joiner {
    pub identity: Identity,
    pub role: Role,
    pub out: OutTx,
}

/// A message to the vault thread. Each session sends its messages in the order it received them.
pub(crate) enum VaultMsg {
    /// The session opened the vault (answered as the `rpc` response `rpc_id`).
    Join {
        peer: PeerId,
        joiner: Joiner,
        rpc_id: u64,
    },
    /// The session left the vault or ended.
    Leave {
        peer: PeerId,
    },
    /// The member's role in this vault changed (still a member of it).
    SetRole {
        peer: PeerId,
        role: Role,
    },
    Rpc {
        peer: PeerId,
        id: u64,
        method: String,
        params: Value,
    },
    Sync {
        peer: PeerId,
        bytes: Vec<u8>,
    },
    Awareness {
        peer: PeerId,
        bytes: Vec<u8>,
    },
    Policy {
        peer: PeerId,
        text: String,
    },
    /// Storage events of writes made outside the server (the desktop itself, other programs):
    /// sent to every session as external changes, and live notes rebase onto the stored text.
    External {
        events: Vec<WireEvent>,
    },
    /// Write every pending change and end the thread; `done` hears when it is written.
    Shutdown {
        done: std::sync::mpsc::Sender<()>,
    },
}

/// The queue of the vault `id`, opening the vault and starting its thread on first use. Blocking
/// (the vault open scans the folder): call it off the async runtime.
pub(crate) fn vault_tx(shared: &Arc<Shared>, id: &str) -> Result<VaultTx> {
    let mut vaults = shared
        .vaults
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(tx) = vaults.get(id)
        && !tx.is_closed()
    {
        return Ok(tx.clone());
    }
    let engine: Box<dyn VaultIo> = match &shared.embedded {
        Some(e) if e.id == id => (e.make)(),
        _ => Box::new(VaultEngine::new(shared.data.open_vault(id)?)),
    };
    let policy_store = PolicyStore::new(shared.data.policy_path(id)?);
    let policy = policy_store.load()?;
    let ydocs = shared.data.state_dir(id)?.join("ydocs");
    let (tx, rx) = mpsc::unbounded_channel();
    let actor = Actor {
        shared: shared.clone(),
        vault_id: id.to_string(),
        engine,
        policy_store,
        policy,
        ydocs,
        peers: BTreeMap::new(),
        next_conn: 0,
        live: BTreeMap::new(),
        ulids: UlidGenerator::new(fill_random),
        window_start: Instant::now(),
        stopping: None,
    };
    let guard = ExitGuard {
        shared: shared.clone(),
        id: id.to_string(),
        tx: tx.clone(),
    };
    std::thread::Builder::new()
        .name("postapad-vault".into())
        .spawn(move || {
            let _guard = guard;
            actor.run(rx);
        })
        .map_err(Error::Io)?;
    vaults.insert(id.to_string(), tx.clone());
    Ok(tx)
}

fn fill_random(b: &mut [u8]) {
    // A failure leaves zeros; ULIDs stay unique within this generator (monotonic).
    let _ = getrandom::fill(b);
}

/// Unregisters the queue when the thread ends (also by a panic), so the next use reopens the vault.
struct ExitGuard {
    shared: Arc<Shared>,
    id: String,
    tx: VaultTx,
}

impl Drop for ExitGuard {
    fn drop(&mut self) {
        let mut vaults = self
            .shared
            .vaults
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if vaults
            .get(&self.id)
            .is_some_and(|t| t.same_channel(&self.tx))
        {
            vaults.remove(&self.id);
        }
    }
}

struct PeerState {
    identity: Identity,
    role: Role,
    /// The connection number used as the cause of storage events.
    conn: u32,
    out: OutTx,
}

/// One open note.
struct Live {
    hub: NoteHub,
    rev: String,
    group: String,
    /// Peers registered with the hub (`connect`), subscribed or not.
    connected: BTreeSet<PeerId>,
    state_dirty: bool,
    /// The lineage of the persisted state file, if any.
    saved_lineage: Option<String>,
    /// The meta stored with the state file last time.
    saved_meta: Option<SavedMeta>,
}

const SAVED_MAGIC: &[u8; 4] = b"PXH2";
/// The first version of the format: no `writing` text.
const SAVED_MAGIC_V1: &[u8; 4] = b"PXH1";
const FLAG_DIRTY: u8 = 1;
const FLAG_WRITING: u8 = 2;

/// What is stored with a hub's CRDT state besides the state itself.
#[derive(Clone, Debug, PartialEq, Eq)]
struct SavedMeta {
    /// The text the hub knew to be on disk.
    disk: String,
    /// The hub holds a change the file lacks.
    dirty: bool,
    /// The text of the file write that was about to start (or in flight) when this was stored.
    writing: Option<String>,
}

fn put_text(out: &mut Vec<u8>, text: &str) {
    let len = u32::try_from(text.len()).unwrap_or(u32::MAX);
    out.extend_from_slice(&len.to_le_bytes());
    out.extend_from_slice(text.as_bytes());
}

fn take_text(rest: &[u8]) -> Option<(String, &[u8])> {
    let (len, rest) = rest.split_at_checked(4)?;
    let len = usize::try_from(u32::from_le_bytes(len.try_into().ok()?)).ok()?;
    let (text, rest) = rest.split_at_checked(len)?;
    Some((String::from_utf8(text.to_vec()).ok()?, rest))
}

/// The text a reopened hub takes as the disk text: a file equal to the stored `writing` text is the hub's own
/// write that landed before its state was stored, so it is the disk text; otherwise the stored `disk`. Twin of
/// `resumeDiskText` in packages/sync; both run fixtures/sync/writing.json.
fn resume_disk_text<'a>(disk: &'a str, writing: Option<&str>, file: &'a str) -> &'a str {
    match writing {
        Some(w) if w == file => file,
        _ => disk,
    }
}

/// A state file: magic, flags (unwritten, writing present), the disk text the hub knew, the
/// text of the write about to start if any (both length-prefixed) and the encoded CRDT state
/// (docs/SYNC.md 9).
fn encode_saved(state: &[u8], meta: &SavedMeta) -> Vec<u8> {
    let extra = meta.writing.as_ref().map_or(0, String::len);
    let mut out = Vec::with_capacity(state.len() + meta.disk.len() + extra + 13);
    out.extend_from_slice(SAVED_MAGIC);
    out.push(
        (if meta.dirty { FLAG_DIRTY } else { 0 })
            | (if meta.writing.is_some() {
                FLAG_WRITING
            } else {
                0
            }),
    );
    put_text(&mut out, &meta.disk);
    if let Some(w) = &meta.writing {
        put_text(&mut out, w);
    }
    out.extend_from_slice(state);
    out
}

/// Splits a state file into (state, meta); `None` when it is damaged. A file of the first
/// version has no `writing` text (the old behaviour).
fn decode_saved(bytes: &[u8]) -> Option<(&[u8], SavedMeta)> {
    let (v1, rest) = match bytes.strip_prefix(SAVED_MAGIC.as_slice()) {
        Some(r) => (false, r),
        None => (true, bytes.strip_prefix(SAVED_MAGIC_V1.as_slice())?),
    };
    let (&flag, rest) = rest.split_first()?;
    let (disk, rest) = take_text(rest)?;
    let (writing, state) = if !v1 && flag & FLAG_WRITING != 0 {
        let (w, rest) = take_text(rest)?;
        (Some(w), rest)
    } else {
        (None, rest)
    };
    Some((
        state,
        SavedMeta {
            disk,
            dirty: flag & FLAG_DIRTY != 0,
            writing,
        },
    ))
}

struct Actor {
    shared: Arc<Shared>,
    vault_id: String,
    engine: Box<dyn VaultIo>,
    policy_store: PolicyStore,
    policy: VaultPolicy,
    ydocs: PathBuf,
    peers: BTreeMap<PeerId, PeerState>,
    next_conn: u32,
    live: BTreeMap<String, Live>,
    ulids: UlidGenerator<fn(&mut [u8])>,
    window_start: Instant,
    /// Set by `Shutdown`: the thread writes everything and ends after this batch.
    stopping: Option<std::sync::mpsc::Sender<()>>,
}

fn sync_mode(m: Mode) -> SyncMode {
    match m {
        Mode::CoEdit => SyncMode::CoEdit,
        Mode::Exclusive => SyncMode::Exclusive,
        Mode::View => SyncMode::View,
    }
}

fn server_mode(m: SyncMode) -> Mode {
    match m {
        SyncMode::CoEdit => Mode::CoEdit,
        SyncMode::Exclusive => Mode::Exclusive,
        SyncMode::View => Mode::View,
    }
}

pub(crate) fn sync_role(r: Role) -> SyncRole {
    match r {
        Role::Owner => SyncRole::Owner,
        Role::Editor => SyncRole::Editor,
        Role::Viewer => SyncRole::Viewer,
    }
}

fn role_name(r: Role) -> &'static str {
    match r {
        Role::Owner => "owner",
        Role::Editor => "editor",
        Role::Viewer => "viewer",
    }
}

/// The note a storage call is about, for per-note blocks.
fn note_of(p: &Params) -> Option<&str> {
    Some(match p {
        Params::Write(p) => &p.id,
        Params::Move(p) => &p.id,
        Params::Trash(p) | Params::Restore(p) | Params::Purge(p) => &p.id,
        Params::PutBlob(p) => &p.note_id,
        Params::TrashBlob(p) | Params::RestoreBlob(p) => &p.note_id,
        Params::SaveRevision(p) => &p.note_id,
        Params::RestoreRevision(p) => &p.note_id,
        _ => return None,
    })
}

/// `YYYY-MM-DDTHH:MM:SSZ` for milliseconds since 1970 (UTC).
fn iso_utc(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

/// Prefix of a conflict copy's title (stored data: never translated).
const CONFLICT_PREFIX: &str = "Conflict: ";
/// Code points of the original title kept in a conflict copy's title.
const COPY_TITLE_MAX: usize = 80;
/// Write attempts per hub and flush (a revision conflict costs one).
const WRITE_ATTEMPTS: usize = 4;
/// The rate window of live-sync updates.
const RATE_WINDOW: Duration = Duration::from_secs(1);

impl Actor {
    fn run(mut self, mut rx: mpsc::UnboundedReceiver<VaultMsg>) {
        while let Some(msg) = rx.blocking_recv() {
            self.handle(msg);
            // Everything already queued first, then one coalesced write per hub.
            while let Ok(msg) = rx.try_recv() {
                self.handle(msg);
            }
            self.flush_all();
            if let Some(done) = self.stopping.take() {
                // Everything queued before the shutdown has run and is written; the saved hub
                // state is a cache and was written by the flush when it changed.
                let _ = done.send(());
                return;
            }
            self.reap_idle();
        }
        self.flush_all();
    }

    fn handle(&mut self, msg: VaultMsg) {
        if self.window_start.elapsed() >= RATE_WINDOW {
            // A rate limit, not an ordering: which window an update falls in never changes a result
            // other than an explicit `rate-limited` refusal.
            self.window_start = Instant::now();
            for l in self.live.values_mut() {
                l.hub.end_rate_window();
            }
        }
        match msg {
            VaultMsg::Join {
                peer,
                joiner,
                rpc_id,
            } => self.join(peer, joiner, rpc_id),
            VaultMsg::Leave { peer } => self.leave(peer),
            VaultMsg::SetRole { peer, role } => self.set_role(peer, role),
            VaultMsg::Rpc {
                peer,
                id,
                method,
                params,
            } => self.rpc(peer, id, &method, params),
            VaultMsg::Sync { peer, bytes } => self.sync(peer, &bytes),
            VaultMsg::Awareness { peer, bytes } => self.awareness(peer, &bytes),
            VaultMsg::Policy { peer, text } => self.policy_message(peer, &text),
            VaultMsg::External { events } => {
                let events: Vec<(u32, WireEvent)> = events.into_iter().map(|e| (0, e)).collect();
                self.broadcast_events(&events);
                self.after_events(&events);
            }
            VaultMsg::Shutdown { done } => self.stopping = Some(done),
        }
    }

    // ---- sessions ----

    fn send(&self, peer: PeerId, out: Out) {
        if let Some(p) = self.peers.get(&peer) {
            // A session that ended has dropped its receiver; nothing to do.
            let _ = p.out.send(out);
        }
    }

    fn reply(&self, peer: PeerId, id: u64, result: &std::result::Result<Value, WireError>) {
        self.send(peer, Out::Rpc(rpc::encode_response(Some(id), result)));
    }

    fn join(&mut self, peer: PeerId, joiner: Joiner, rpc_id: u64) {
        self.leave(peer);
        self.next_conn = self.next_conn.wrapping_add(1).max(1);
        let role = joiner.role;
        self.peers.insert(
            peer,
            PeerState {
                identity: joiner.identity,
                role,
                conn: self.next_conn,
                out: joiner.out,
            },
        );
        let info = self.engine.hello_info();
        let result = Ok(json!({
            "vault": self.vault_id,
            "role": role_name(role),
            "mode": sync_mode(self.policy.effective_mode(self.shared.config.default_mode)).as_str(),
            "readOnly": info.vault.read_only,
            "capabilities": info.capabilities,
            "limits": info.limits,
        }));
        self.reply(peer, rpc_id, &result);
    }

    fn leave(&mut self, peer: PeerId) {
        let notes: Vec<String> = self
            .live
            .iter()
            .filter(|(_, l)| l.connected.contains(&peer))
            .map(|(n, _)| n.clone())
            .collect();
        for note in notes {
            if let Some(l) = self.live.get_mut(&note) {
                l.connected.remove(&peer);
                let out = l.hub.disconnect(peer);
                self.route(&note, out);
            }
        }
        self.peers.remove(&peer);
    }

    fn set_role(&mut self, peer: PeerId, role: Role) {
        let Some(p) = self.peers.get_mut(&peer) else {
            return;
        };
        p.role = role;
        let notes: Vec<String> = self
            .live
            .iter()
            .filter(|(_, l)| l.connected.contains(&peer))
            .map(|(n, _)| n.clone())
            .collect();
        for note in notes {
            if let Some(l) = self.live.get_mut(&note) {
                let out = l.hub.set_role(peer, sync_role(role));
                self.route(&note, out);
            }
        }
    }

    // ---- rpc ----

    /// Whether a blocked note lives in `group` or below it.
    fn group_has_blocked(&mut self, group: &str) -> bool {
        let ids: Vec<String> = self.policy.blocks.keys().cloned().collect();
        ids.iter().any(|id| {
            self.read_note(id).is_some_and(|(_, _, g)| {
                g == group || g.strip_prefix(group).is_some_and(|r| r.starts_with('/'))
            })
        })
    }

    fn rpc(&mut self, peer: PeerId, id: u64, method: &str, params: Value) {
        let Some(p) = self.peers.get(&peer) else {
            return;
        };
        let (role, conn) = (p.role, p.conn);
        let Some(action) = rpc::vault_action(method) else {
            self.reply(peer, id, &Err(WireError::unknown_method()));
            return;
        };
        let params = match Params::parse(method, params, &SidecarLimits::default()) {
            Ok(p) => p,
            Err(e) => {
                self.reply(peer, id, &Err(e));
                return;
            }
        };
        let default = self.shared.config.default_mode;
        // A group call names no note: it is refused as a whole when any note it moves or trashes is blocked
        // (only owners write a blocked note). Nothing is skipped, so a group is never left half done.
        let group = match &params {
            Params::TrashGroup(p) => Some(p.path.as_str()),
            Params::RenameGroup(p) => Some(p.from.as_str()),
            _ => None,
        };
        let blocked_group = role != Role::Owner && group.is_some_and(|g| self.group_has_blocked(g));
        if blocked_group
            || self
                .policy
                .check(role, action, note_of(&params), default)
                .is_err()
        {
            self.reply(
                peer,
                id,
                &Err(rpc::error(code::DENIED, "not allowed for this member")),
            );
            return;
        }
        // Flush first: the call sees the hubs' latest text and checks its expected revision
        // against it.
        self.flush_all();
        let (result, events) = self.engine.call_direct(conn, params);
        self.broadcast_events(&events);
        self.reply(peer, id, &result);
        self.after_events(&events);
    }

    /// Sends storage events to every session of the vault; `local` for the one that caused them.
    fn broadcast_events(&self, events: &[(u32, WireEvent)]) {
        for (cause, event) in events {
            let Ok(ev) = serde_json::to_value(event) else {
                continue;
            };
            for p in self.peers.values() {
                let _ = p
                    .out
                    .send(Out::Rpc(rpc::encode_event(*cause == p.conn, &ev)));
            }
        }
    }

    /// A storage call changed notes that are live: rebase their hubs onto the stored text, or close
    /// them when the note is gone.
    fn after_events(&mut self, events: &[(u32, WireEvent)]) {
        let notes: BTreeSet<String> = events
            .iter()
            .filter_map(|(_, e)| match e {
                WireEvent::Note { id, .. } => Some(id.to_ascii_uppercase()),
                _ => None,
            })
            .filter(|id| self.live.contains_key(id))
            .collect();
        for note in notes {
            match self.read_note(&note) {
                Some((text, rev, group)) => {
                    if let Some(l) = self.live.get_mut(&note) {
                        l.rev = rev;
                        l.group = group;
                    }
                    self.external_change(&note, &text);
                }
                None => self.close_hub(&note),
            }
        }
    }

    fn read_note(&mut self, id: &str) -> Option<(String, String, String)> {
        let (res, _) = self
            .engine
            .call_direct(0, Params::Read(IdParams { id: id.to_string() }));
        let v = res.ok()?;
        if !v["trashedAt"].is_null() {
            return None;
        }
        Some((
            v["text"].as_str()?.to_string(),
            v["rev"].as_str()?.to_string(),
            v["group"].as_str().unwrap_or("").to_string(),
        ))
    }

    // ---- hubs ----

    fn hub_options(&self) -> HubOptions {
        let l = &self.shared.config.limits;
        HubOptions {
            host: Identity {
                device_id: self.shared.device_id.clone(),
                name: "Server".into(),
            },
            client_id: None,
            limits: HubLimits {
                max_doc_bytes: usize::try_from(l.max_doc_bytes).unwrap_or(usize::MAX),
                max_participants: l.max_participants as usize,
                max_updates_per_window: Some(l.max_updates_per_second),
                max_requests_per_window: Some(l.max_updates_per_second),
                max_awareness_per_window: Some(l.max_updates_per_second),
                ..HubLimits::default()
            },
        }
    }

    fn new_lineage(&mut self) -> Option<String> {
        let t = u64::try_from(wall_ms()).unwrap_or(0);
        self.ulids.generate(t).ok()
    }

    /// The persisted state of `note` with the newest lineage, if any.
    fn saved_state(&self, note: &str) -> Option<(String, Vec<u8>)> {
        let prefix = format!("{note}.");
        let mut best: Option<String> = None;
        for e in fs::read_dir(&self.ydocs).ok()?.flatten() {
            let Some(name) = e.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if let Some(lineage) = name
                .strip_prefix(&prefix)
                .and_then(|r| r.strip_suffix(".bin"))
                && ydoc_file_name(note, lineage).as_deref() == Some(name.as_str())
                && best.as_deref().is_none_or(|b| lineage > b)
            {
                best = Some(lineage.to_string());
            }
        }
        let lineage = best?;
        let bytes = fs::read(self.ydocs.join(ydoc_file_name(note, &lineage)?)).ok()?;
        Some((lineage, bytes))
    }

    /// Reports the stored file to a hub that has nothing unwritten; a new lineage when the change cannot be
    /// expressed. `None` when no lineage could be started.
    fn settle_external(&mut self, mut h: NoteHub, text: &str) -> Option<NoteHub> {
        match h.external_change(text) {
            ExternalOutcome::Unchanged | ExternalOutcome::Rebased(_) => Some(h),
            ExternalOutcome::NewLineage | ExternalOutcome::FlushFirst => {
                let lin = self.new_lineage()?;
                h.start_new_lineage(text, &lin).ok()?;
                Some(h)
            }
        }
    }

    /// Opens the hub of `note` from its persisted state or as a new lineage of the stored file.
    fn open_hub(&mut self, note: &str) -> bool {
        let Some((text, rev, group)) = self.read_note(note) else {
            return false;
        };
        let opts = self.hub_options();
        let mut saved_lineage = None;
        let mut saved_meta = None;
        let mut hub = None;
        if let Some((lineage, bytes)) = self.saved_state(note)
            && let Some((state, meta)) = decode_saved(&bytes)
            && let Ok(mut h) = NoteHub::from_state(state, &text, &opts)
            && h.note_id() == note
        {
            saved_lineage = Some(lineage);
            // A file equal to the write that was about to start is the hub's own write that landed
            // before its state was stored: that text is the disk text, not an outside change.
            let disk = resume_disk_text(&meta.disk, meta.writing.as_deref(), &text).to_string();
            saved_meta = Some(meta);
            // A state ahead of the file holds changes that never reached it: settle them first.
            match h.resume(&disk, &text) {
                ResumeOutcome::Pending => hub = Some(h),
                ResumeOutcome::Merged(_) => {
                    saved_meta = None;
                    hub = Some(h);
                }
                ResumeOutcome::Conflict { local } => {
                    if !self.conflict_copy(&local, &group) {
                        // Nothing was changed: the state stays for the next try.
                        return false;
                    }
                    saved_meta = None;
                    hub = self.settle_external(h, &text);
                }
                ResumeOutcome::External => hub = self.settle_external(h, &text),
            }
        }
        let hub = if let Some(h) = hub {
            h
        } else {
            let Some(lineage) = self.new_lineage() else {
                return false;
            };
            let epoch = next_epoch(None);
            let info = LineageInfo {
                note_id: note.to_string(),
                lineage,
                epoch,
            };
            match NoteHub::open(&text, &info, &opts) {
                Ok(h) => h,
                Err(_) => return false,
            }
        };
        let mut live = Live {
            hub,
            rev,
            group,
            connected: BTreeSet::new(),
            state_dirty: true,
            saved_lineage,
            saved_meta,
        };
        let mode = sync_mode(self.policy.effective_mode(self.shared.config.default_mode));
        let _ = live.hub.set_mode(mode);
        let _ = live.hub.set_blocked(self.policy.is_blocked(note));
        self.live.insert(note.to_string(), live);
        true
    }

    /// Closes the hub of a note that is gone (trashed, purged): its subscribers are told.
    fn close_hub(&mut self, note: &str) {
        let Some(l) = self.live.remove(note) else {
            return;
        };
        let frame = encode_frame(&SyncFrame::Refused {
            note_id: note.to_string(),
            reason: "unknown-note".into(),
        });
        for p in l.hub.subscribers() {
            self.send(p, Out::Sync(frame.clone()));
        }
    }

    /// Sends a hub's output, resolving its targets against the note's subscribers now.
    fn route(&mut self, note: &str, out: HubOutput) {
        let Some(l) = self.live.get_mut(note) else {
            return;
        };
        if out.state_changed {
            l.state_dirty = true;
        }
        let subs = l.hub.subscribers();
        let resolve = |to: Target| -> Vec<PeerId> {
            match to {
                Target::All => subs.clone(),
                Target::Peer(p) => vec![p],
                Target::Except(x) => subs.iter().copied().filter(|p| *p != x).collect(),
            }
        };
        let max = postapad_protocol::session::wire::MESSAGE_MAX;
        let mut oversize: BTreeSet<PeerId> = BTreeSet::new();
        for o in out.send {
            match o {
                Outgoing::Sync { to, frame } => {
                    for p in resolve(to) {
                        if frame.len() > max {
                            oversize.insert(p);
                        } else {
                            self.send(p, Out::Sync(frame.clone()));
                        }
                    }
                }
                Outgoing::Awareness { to, frame } => {
                    for p in resolve(to) {
                        if frame.len() <= max {
                            self.send(p, Out::Awareness(frame.clone()));
                        }
                    }
                }
                Outgoing::Policy { to, message } => {
                    let text = message.encode().into_bytes();
                    for p in resolve(to) {
                        self.send(p, Out::Policy(text.clone()));
                    }
                }
            }
        }
        // A sync message the session cannot carry (over one session message): the guest is
        // unsubscribed and told, never left silently behind.
        for p in oversize {
            let unsub = encode_frame(&SyncFrame::Unsubscribe {
                note_id: note.to_string(),
            });
            let drop_out = self
                .live
                .get_mut(note)
                .map(|l| l.hub.handle_frame(p, &unsub));
            self.send(
                p,
                Out::Sync(encode_frame(&SyncFrame::Refused {
                    note_id: note.to_string(),
                    reason: "too-large".into(),
                })),
            );
            if let Some(o) = drop_out {
                self.route(note, o);
            }
        }
    }

    fn refuse_unknown(&self, peer: PeerId, note: &str) {
        self.send(
            peer,
            Out::Sync(encode_frame(&SyncFrame::Refused {
                note_id: note.to_string(),
                reason: "unknown-note".into(),
            })),
        );
    }

    /// Registers `peer` with the hub of `note` (once).
    fn ensure_connected(&mut self, peer: PeerId, note: &str) {
        let Some(p) = self.peers.get(&peer) else {
            return;
        };
        let (identity, role) = (p.identity.clone(), sync_role(p.role));
        if let Some(l) = self.live.get_mut(note)
            && l.connected.insert(peer)
        {
            l.hub.connect(peer, identity, role);
        }
    }

    fn sync(&mut self, peer: PeerId, bytes: &[u8]) {
        if !self.peers.contains_key(&peer) {
            return;
        }
        let Some(frame) = decode_frame(bytes) else {
            // Without a readable note id there is no hub to answer for.
            return;
        };
        let note = frame.note_id().to_string();
        if !self.live.contains_key(&note) {
            let opened = matches!(frame, SyncFrame::Subscribe { .. })
                && is_valid_note_id(&note)
                && self.open_hub(&note);
            if !opened {
                if !matches!(frame, SyncFrame::Unsubscribe { .. }) {
                    self.refuse_unknown(peer, &note);
                }
                return;
            }
        }
        self.ensure_connected(peer, &note);
        let Some(l) = self.live.get_mut(&note) else {
            return;
        };
        let out = l.hub.handle_frame(peer, bytes);
        self.route(&note, out);
    }

    fn awareness(&mut self, peer: PeerId, bytes: &[u8]) {
        let Some((note, update)) = split_awareness_frame(bytes) else {
            return;
        };
        let (note, update) = (note.to_string(), update.to_vec());
        let connected = self
            .live
            .get(&note)
            .is_some_and(|l| l.connected.contains(&peer));
        if !connected {
            self.refuse_unknown(peer, &note);
            return;
        }
        if let Some(l) = self.live.get_mut(&note) {
            let out = l.hub.handle_awareness(peer, &update);
            self.route(&note, out);
        }
    }

    // ---- external changes and writes ----

    fn external_change(&mut self, note: &str, text: &str) {
        for _ in 0..2 {
            let Some(l) = self.live.get_mut(note) else {
                return;
            };
            match l.hub.external_change(text) {
                ExternalOutcome::Unchanged => return,
                ExternalOutcome::Rebased(out) => {
                    self.route(note, out);
                    return;
                }
                ExternalOutcome::FlushFirst => self.flush(note),
                ExternalOutcome::NewLineage => {
                    let started = self
                        .new_lineage()
                        .and_then(|lin| {
                            self.live
                                .get_mut(note)
                                .map(|l| l.hub.start_new_lineage(text, &lin))
                        })
                        .and_then(std::result::Result::ok);
                    match started {
                        Some(out) => self.route(note, out),
                        None => self.close_hub(note),
                    }
                    return;
                }
            }
        }
    }

    fn flush_all(&mut self) {
        let notes: Vec<String> = self.live.keys().cloned().collect();
        for note in notes {
            self.flush(&note);
        }
    }

    /// Writes the hub's pending text with the note's expected revision. A revision conflict means
    /// someone else changed the file: the two changes are merged by lines, or the other text is
    /// kept as a `Conflict:` copy and the hub's text is written again. Never overwrites unseen text.
    fn flush(&mut self, note: &str) {
        for _ in 0..WRITE_ATTEMPTS {
            let Some(l) = self.live.get_mut(note) else {
                return;
            };
            let Some(w) = l.hub.take_write() else {
                break;
            };
            let params = Params::Write(WriteParams {
                id: note.to_string(),
                text: w.text.clone(),
                expected_rev: l.rev.clone(),
            });
            // The text about to be written is stored first, so a stop between the write and the
            // next persist is not mistaken for an outside change on reopen.
            self.persist(note);
            let (res, events) = self.engine.call_direct(0, params);
            self.broadcast_events(&events);
            match res {
                Ok(v) => {
                    if let Some(l) = self.live.get_mut(note) {
                        l.hub.written(&w);
                        if let Some(rev) = v["rev"].as_str() {
                            l.rev = rev.to_string();
                        }
                    }
                }
                Err(e) if e.code == "conflict" => {
                    let Some((file, rev, group)) = self.read_note(note) else {
                        if let Some(l) = self.live.get_mut(note) {
                            l.hub.write_failed(&w);
                        }
                        self.close_hub(note);
                        return;
                    };
                    let Some(l) = self.live.get_mut(note) else {
                        return;
                    };
                    l.rev = rev;
                    l.group.clone_from(&group);
                    match l.hub.resolve_write_conflict(&w, &file) {
                        ConflictOutcome::Settled(out) | ConflictOutcome::Merged(out) => {
                            self.route(note, out);
                        }
                        ConflictOutcome::Conflict { external } => {
                            if !self.conflict_copy(&external, &group) {
                                // The other text could not be kept: never write over it. The hub keeps
                                // its text and the disk text it had, so a later open finds the overlap
                                // again; the note's session ends.
                                if let Some(l) = self.live.get_mut(note) {
                                    l.hub.hold_unwritten(&w.base);
                                }
                                self.persist(note);
                                self.close_hub(note);
                                return;
                            }
                        }
                    }
                }
                Err(e) if e.code == "not-found" || e.code == "trashed" => {
                    if let Some(l) = self.live.get_mut(note) {
                        l.hub.write_failed(&w);
                    }
                    self.close_hub(note);
                    return;
                }
                Err(_) => {
                    // Stays pending; the next flush tries again.
                    if let Some(l) = self.live.get_mut(note) {
                        l.hub.write_failed(&w);
                    }
                    break;
                }
            }
        }
        self.persist(note);
    }

    /// Keeps a text the hub could not merge as a new note `Conflict: <title>` (nothing is lost).
    /// Returns whether the copy was stored.
    fn conflict_copy(&mut self, text: &str, group: &str) -> bool {
        let Some(id) = self.new_lineage() else {
            return false;
        };
        let title: String = display_title(&parse_note(text))
            .chars()
            .take(COPY_TITLE_MAX)
            .collect();
        let title = format!("{CONFLICT_PREFIX}{title}");
        let now = iso_utc(wall_ms());
        let patch = Patch::new()
            .set(NoteKey::Id, MetaValue::str(&id))
            .set(NoteKey::Title, MetaValue::str(&title))
            .set(NoteKey::Updated, MetaValue::str(&now));
        let copy = update_metadata(
            text,
            &patch,
            EditOptions {
                allow_id_change: true,
            },
        )
        .or_else(|_| create_note_text(&patch.set(NoteKey::Created, MetaValue::str(&now)), text));
        let Ok(copy) = copy else {
            return false;
        };
        let (res, events) = self.engine.call_direct(
            0,
            Params::Create(CreateParams {
                text: copy,
                group: Some(group.to_string()),
            }),
        );
        self.broadcast_events(&events);
        res.is_ok()
    }

    /// Writes the hub's CRDT state (a cache outside the vault) when it changed.
    fn persist(&mut self, note: &str) {
        let Some(l) = self.live.get_mut(note) else {
            return;
        };
        let meta = SavedMeta {
            disk: l.hub.disk_text().to_string(),
            dirty: l.hub.unwritten(),
            writing: l.hub.writing_text().map(str::to_string),
        };
        if !l.state_dirty && l.saved_meta.as_ref() == Some(&meta) {
            return;
        }
        let lineage = l.hub.lineage().lineage.clone();
        let Some(name) = ydoc_file_name(note, &lineage) else {
            return;
        };
        if fs::create_dir_all(&self.ydocs).is_err()
            || data::atomic_write(
                &self.ydocs.join(&name),
                &encode_saved(&l.hub.encode_state(), &meta),
            )
            .is_err()
        {
            // Losing the cache costs only a new lineage next time (docs/SYNC.md 9).
            return;
        }
        l.state_dirty = false;
        l.saved_meta = Some(meta);
        if let Some(old) = l.saved_lineage.replace(lineage.clone())
            && old != lineage
            && let Some(old_name) = ydoc_file_name(note, &old)
        {
            let _ = fs::remove_file(self.ydocs.join(old_name));
        }
    }

    /// Drops hubs nobody is subscribed to once their text is written (compacting large states).
    fn reap_idle(&mut self) {
        let idle: Vec<String> = self
            .live
            .iter()
            .filter(|(_, l)| l.hub.subscriber_count() == 0)
            .map(|(n, _)| n.clone())
            .collect();
        for note in idle {
            let Some(l) = self.live.get_mut(&note) else {
                continue;
            };
            // A change that could not be written yet keeps the hub open.
            if let Some(w) = l.hub.take_write() {
                l.hub.write_failed(&w);
                continue;
            }
            if let Some(lin) = self
                .ulids
                .generate(u64::try_from(wall_ms()).unwrap_or(0))
                .ok()
                && let Some(l) = self.live.get_mut(&note)
                && l.hub.compact_if_idle(&lin)
            {
                l.state_dirty = true;
            }
            self.persist(&note);
            self.live.remove(&note);
        }
    }

    // ---- policy ----

    /// `note_id`: the note the request named (`None` for `set-mode`, which names none).
    fn policy_error(&self, peer: PeerId, note_id: Option<&str>, request: &str, reason: &str) {
        let m = PolicyMessage::Error {
            note_id: note_id.map(str::to_owned),
            request: request.into(),
            reason: reason.into(),
        };
        self.send(peer, Out::Policy(m.encode().into_bytes()));
    }

    fn policy_message(&mut self, peer: PeerId, text: &str) {
        let Some(p) = self.peers.get(&peer) else {
            return;
        };
        let role = p.role;
        let Some(msg) = PolicyMessage::decode(text) else {
            return;
        };
        let owner = role.allows(Action::ManagePolicy);
        match msg {
            PolicyMessage::SetMode { mode } => {
                if !owner {
                    return self.policy_error(peer, None, "set-mode", "not-owner");
                }
                let m = server_mode(mode);
                if self.policy_store.set_mode(Some(m)).is_err() {
                    return;
                }
                self.policy.mode = Some(m);
                let notes: Vec<String> = self.live.keys().cloned().collect();
                for note in notes {
                    if let Some(l) = self.live.get_mut(&note) {
                        let out = l.hub.set_mode(mode);
                        self.route(&note, out);
                    }
                }
            }
            PolicyMessage::Block { note_id, blocked } => {
                if !owner {
                    return self.policy_error(peer, Some(&note_id), "block", "not-owner");
                }
                if !is_valid_note_id(&note_id.to_ascii_uppercase()) {
                    return self.policy_error(peer, Some(&note_id), "block", "unknown-note");
                }
                let by = p.identity.device_id.clone();
                let stored = if blocked {
                    self.policy_store.block(&note_id, &by, wall_ms())
                } else {
                    self.policy_store.unblock(&note_id)
                };
                if stored.is_err() {
                    return;
                }
                if let Ok(policy) = self.policy_store.load() {
                    self.policy = policy;
                }
                let note = note_id.to_ascii_uppercase();
                if let Some(l) = self.live.get_mut(&note) {
                    let out = l.hub.set_blocked(blocked);
                    self.route(&note, out);
                }
            }
            // The exclusive-mode handover is the note hub's: it keeps the open requests (one per
            // device and note), asks the editor and sends the outcome.
            PolicyMessage::TakeoverRequest { ref note_id, .. }
            | PolicyMessage::TakeoverAnswer { ref note_id, .. }
            | PolicyMessage::TakeoverCancel { ref note_id, .. } => {
                let note = note_id.clone();
                let Some(l) = self.live.get_mut(&note) else {
                    if matches!(msg, PolicyMessage::TakeoverRequest { .. }) {
                        self.policy_error(peer, Some(&note), "takeover-request", "unknown-note");
                    }
                    return;
                };
                if let Some(out) = l.hub.handle_policy(peer, &msg) {
                    self.route(&note, out);
                }
            }
            // Only the hub sends these; `share` and `unshare` pass between devices, never to a server.
            PolicyMessage::State(_)
            | PolicyMessage::TakeoverAsk { .. }
            | PolicyMessage::TakeoverResult { .. }
            | PolicyMessage::TakeoverWithdrawn { .. }
            | PolicyMessage::Error { .. }
            | PolicyMessage::Share { .. }
            | PolicyMessage::Unshare { .. } => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        Actor, BTreeMap, CreateParams, Instant, Params, SAVED_MAGIC_V1, SavedMeta, UlidGenerator,
        VaultEngine, WriteParams, decode_saved, encode_saved, fill_random, iso_utc, ydoc_file_name,
    };
    use crate::data::DataDir;
    use crate::net::Server;
    use crate::policy::PolicyStore;
    use postapad_sync::yrs::Text as _;

    fn meta(disk: &str, dirty: bool, writing: Option<&str>) -> SavedMeta {
        SavedMeta {
            disk: disk.to_string(),
            dirty,
            writing: writing.map(str::to_string),
        }
    }

    #[test]
    fn a_state_file_keeps_the_disk_text_and_the_unwritten_flag() {
        let m = meta("안녕\r\n🙂", true, None);
        let bytes = encode_saved(&[1, 2, 3], &m);
        assert_eq!(decode_saved(&bytes), Some((&[1u8, 2, 3][..], m)));
        let clean = encode_saved(&[], &meta("", false, None));
        assert_eq!(decode_saved(&clean), Some((&[][..], meta("", false, None))));
        assert_eq!(decode_saved(&bytes[..6]), None);
        assert_eq!(decode_saved(b"nope"), None);
    }

    #[test]
    fn a_state_file_keeps_the_text_of_the_write_about_to_start() {
        let m = meta("old", true, Some("새 글\r\n"));
        let bytes = encode_saved(&[9, 8], &m);
        assert_eq!(decode_saved(&bytes), Some((&[9u8, 8][..], m)));
        assert_eq!(decode_saved(&bytes[..8]), None);
    }

    #[test]
    fn the_writing_rule_matches_the_shared_corpus() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../fixtures/sync/writing.json"
        );
        let v: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let cases = v["cases"].as_array().unwrap();
        assert!(!cases.is_empty());
        for c in cases {
            let s = |k: &str| c[k].as_str().unwrap().to_string();
            let writing = c["writing"].as_str();
            let disk = super::resume_disk_text(&s("base"), writing, &s("file")).to_string();
            assert_eq!(disk, s("disk"), "{}", c["id"]);
            assert_eq!(
                disk != s("file"),
                c["outsideEdit"].as_bool().unwrap(),
                "{}",
                c["id"]
            );
        }
    }

    #[test]
    fn a_first_version_state_file_has_no_writing_text() {
        let mut old = SAVED_MAGIC_V1.to_vec();
        old.push(1);
        old.extend_from_slice(&3u32.to_le_bytes());
        old.extend_from_slice(b"abc");
        old.extend_from_slice(&[7, 7]);
        assert_eq!(
            decode_saved(&old),
            Some((&[7u8, 7][..], meta("abc", true, None)))
        );
    }

    #[test]
    fn iso_dates() {
        assert_eq!(iso_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_utc(951_782_400_000), "2000-02-29T00:00:00Z");
        assert_eq!(iso_utc(1_733_616_000_123), "2024-12-08T00:00:00Z");
    }

    const NOTE: &str = "01JF0000000000000000000001";
    const FILE: &str = "---\nid: 01JF0000000000000000000001\ntitle: T\n---\nline1\nline2\n";

    fn actor(server: &Server) -> Actor {
        let shared = server.shared.clone();
        let policy_store = PolicyStore::new(shared.data.policy_path("main").unwrap());
        let policy = policy_store.load().unwrap();
        Actor {
            engine: Box::new(VaultEngine::new(shared.data.open_vault("main").unwrap())),
            vault_id: "main".into(),
            policy_store,
            policy,
            ydocs: shared.data.state_dir("main").unwrap().join("ydocs"),
            shared,
            peers: BTreeMap::new(),
            next_conn: 0,
            live: BTreeMap::new(),
            ulids: UlidGenerator::new(fill_random),
            window_start: Instant::now(),
            stopping: None,
        }
    }

    fn note_files(data: &DataDir) -> usize {
        fn walk(dir: &std::path::Path) -> usize {
            std::fs::read_dir(dir).map_or(0, |d| {
                d.flatten()
                    .map(|e| {
                        let p = e.path();
                        if p.is_dir() {
                            walk(&p)
                        } else {
                            usize::from(p.extension().is_some_and(|x| x == "md"))
                        }
                    })
                    .sum()
            })
        }
        walk(&data.vault_dir("main").unwrap())
    }

    /// The server stopped after the hub wrote a note file and before it stored the state that
    /// records the write. The state is also ahead of that write by one more edit.
    fn crash_after_write(with_writing: bool) -> (String, bool, usize) {
        let tmp = tempfile::tempdir().unwrap();
        let data = DataDir::init(&tmp.path().canonicalize().unwrap()).unwrap();
        drop(data.create_vault("main").unwrap());
        let server =
            Server::with_config(data.clone(), crate::config::ServerConfig::default()).unwrap();
        let mut a = actor(&server);
        let (created, _) = a.engine.call_direct(
            0,
            Params::Create(CreateParams {
                text: FILE.into(),
                group: None,
            }),
        );
        created.unwrap();
        assert!(a.open_hub(NOTE));
        let l = a.live.get_mut(NOTE).unwrap();
        let disk = l.hub.disk_text().to_string();
        l.hub.local_edit(|d, t| d.body_ref().insert(t, 0, "A"));
        let w = l.hub.take_write().unwrap();
        l.hub.local_edit(|d, t| d.body_ref().insert(t, 0, "B"));
        let saved = SavedMeta {
            disk,
            dirty: true,
            writing: with_writing.then(|| w.text.clone()),
        };
        let name = ydoc_file_name(NOTE, &l.hub.lineage().lineage).unwrap();
        let bytes = encode_saved(&l.hub.encode_state(), &saved);
        let rev = a.read_note(NOTE).unwrap().1;
        let (res, _) = a.engine.call_direct(
            0,
            Params::Write(WriteParams {
                id: NOTE.into(),
                text: w.text,
                expected_rev: rev,
            }),
        );
        res.unwrap();
        std::fs::create_dir_all(&a.ydocs).unwrap();
        std::fs::write(a.ydocs.join(name), bytes).unwrap();
        drop(a);

        let mut b = actor(&server);
        assert!(b.open_hub(NOTE));
        let l = b.live.get(NOTE).unwrap();
        (
            l.hub.text().to_string(),
            l.hub.unwritten(),
            note_files(&data),
        )
    }

    #[test]
    fn a_write_that_landed_before_its_state_was_stored_is_not_an_outside_change() {
        let (text, unwritten, files) = crash_after_write(true);
        assert!(text.contains("BAline1"), "{text}");
        assert!(unwritten, "the later edit is still to be written");
        assert_eq!(files, 1, "no Conflict copy");
    }

    #[test]
    fn without_the_writing_text_the_same_stop_is_settled_as_before() {
        // An old state file: the overlap with the file is kept as a copy (nothing is lost).
        let (_, _, files) = crash_after_write(false);
        assert_eq!(files, 2);
    }
}
