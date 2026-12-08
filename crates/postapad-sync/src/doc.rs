//! The live note document (docs/SYNC.md section 3): one yrs `Doc` per note per lineage. Twin of
//! `packages/sync/src/doc.ts`.
//!
//! | Root | Type | Content |
//! | --- | --- | --- |
//! | `body` | text | exact stored body, line endings as stored |
//! | `fm` | map | frontmatter key → raw entry (string); absent key = no such key; per-key LWW |
//! | `fm0` | map | `prefix` → the stored prefix the lineage started from |
//! | `meta` | map | `v` = `"1"`, `noteId`, `lineage`, `epoch` (decimal string); all strings |
//! | `authors` | map | Yjs client id (decimal string) → `{deviceId, name}`, stamped by the hub |
//!
//! Docs use UTF-16 offsets (`OffsetKind::Utf16`) so positions agree with Yjs, and GC stays on.

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::sync::Arc;

use yrs::types::ToJson;
use yrs::types::text::YChange;
use yrs::updates::decoder::Decode;
use yrs::{
    Any, ClientID, Doc, GetString, Map, MapRef, OffsetKind, Options, Out, ReadTxn, Snapshot,
    StateVector, Text, TextRef, Transact, TransactionMut, Update,
};

use crate::guard::{Split, scan_update};
use crate::materialize::{
    FmMap, count_replacement_chars, fm_for_prefix, fm_of_prefix, is_valid_fm_raw,
    materialize_prefix, materialize_text, split_prefix,
};
use crate::units::{BoundaryError, check_boundary};

/// Root names. Yjs and yrs address root types by name, so these never change.
pub const ROOT_BODY: &str = "body";
pub const ROOT_FM: &str = "fm";
pub const ROOT_FM0: &str = "fm0";
pub const ROOT_META: &str = "meta";
pub const ROOT_AUTHORS: &str = "authors";
/// Every root a note document may have.
pub const ROOT_NAMES: [&str; 5] = [ROOT_BODY, ROOT_FM, ROOT_FM0, ROOT_META, ROOT_AUTHORS];

/// `meta.v`: version of this document model (3.1).
pub const DOC_MODEL_VERSION: &str = "1";

/// Transaction origins. Origins never travel over the wire; they tell local observers where a
/// change came from.
pub const ORIGIN_HUB: &str = "hub";
pub const ORIGIN_EXTERNAL: &str = "external";
pub const ORIGIN_LOCAL: &str = "local";
pub const ORIGIN_REMOTE: &str = "remote";

/// Lineage identity stored in `meta`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LineageInfo {
    pub note_id: String,
    /// ULID of the lineage.
    pub lineage: String,
    /// Positive integer; one more than the previous lineage of the note on this hub.
    pub epoch: u64,
}

/// Hub-stamped identity of a Yjs client (`authors` value), and the authenticated identity of a
/// participant.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct AuthorStamp {
    pub device_id: String,
    pub name: String,
}

/// Errors of document operations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ModelError {
    /// `epoch` must be a positive integer.
    BadEpoch,
    /// Bytes that do not decode as a v1 update.
    Malformed(String),
    /// The update could not be applied.
    Apply(String),
    /// An edit position breaks the boundary rules.
    Boundary(BoundaryError),
    /// The document holds no lineage (`meta` missing or malformed).
    NoLineage,
    /// The document does not materialize to the file it was made from (a bug).
    Mismatch,
}

impl fmt::Display for ModelError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ModelError::BadEpoch => f.write_str("epoch must be a positive integer"),
            ModelError::Malformed(e) => write!(f, "malformed: {e}"),
            ModelError::Apply(e) => write!(f, "apply failed: {e}"),
            ModelError::Boundary(b) => f.write_str(b.as_str()),
            ModelError::NoLineage => f.write_str("no lineage"),
            ModelError::Mismatch => f.write_str("document does not materialize to the file"),
        }
    }
}

impl std::error::Error for ModelError {}

/// Options of every note document: UTF-16 offsets, GC on, a fixed or random client id.
#[must_use]
pub fn doc_options(client_id: Option<u64>) -> Options {
    let mut options = match client_id {
        Some(id) => Options::with_client_id(ClientID::new(id)),
        None => Options::default(),
    };
    options.offset_kind = OffsetKind::Utf16;
    options.skip_gc = false;
    options
}

fn out_string(v: Option<Out>) -> Option<String> {
    match v {
        Some(Out::Any(Any::String(s))) => Some(s.to_string()),
        _ => None,
    }
}

/// Whether `s` is a decimal epoch: no leading zero, at most 16 digits.
fn is_epoch(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && b.len() <= 16 && b[0] != b'0' && b.iter().all(u8::is_ascii_digit)
}

/// Why the hub refuses a guest update (5.4).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateRefusal {
    /// The bytes do not decode as a Yjs v1 update.
    Malformed,
    /// The update depends on changes the hub does not have; the guest must resync.
    Incomplete,
    /// The update touches `fm0`, `meta`, `authors` or another root type.
    HubOnly,
    /// The body would hold formatting, embeds or non-text content.
    InvalidContent,
    /// The update splits a UTF-16 surrogate pair or a CRLF line break.
    SplitCharacter,
    /// A frontmatter value is not one well-formed entry for its key, or the prefix would not read
    /// back per key.
    InvalidFrontmatter,
}

impl UpdateRefusal {
    #[must_use]
    pub fn code(self) -> &'static str {
        match self {
            UpdateRefusal::Malformed => "malformed",
            UpdateRefusal::Incomplete => "incomplete",
            UpdateRefusal::HubOnly => "hub-only",
            UpdateRefusal::InvalidContent => "invalid-content",
            UpdateRefusal::SplitCharacter => "split-character",
            UpdateRefusal::InvalidFrontmatter => "invalid-frontmatter",
        }
    }
}

/// A note document with its roots.
pub struct NoteDoc {
    doc: Doc,
    body: TextRef,
    fm: MapRef,
    fm0: MapRef,
    meta: MapRef,
    authors: MapRef,
}

impl fmt::Debug for NoteDoc {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Never print note content.
        f.debug_struct("NoteDoc")
            .field("client_id", &self.client_id())
            .finish_non_exhaustive()
    }
}

impl NoteDoc {
    /// A new empty replica (a guest before it syncs). `None` picks a random client id.
    #[must_use]
    pub fn new(client_id: Option<u64>) -> Self {
        let doc = Doc::with_options(doc_options(client_id));
        let body = doc.get_or_insert_text(ROOT_BODY);
        let fm = doc.get_or_insert_map(ROOT_FM);
        let fm0 = doc.get_or_insert_map(ROOT_FM0);
        let meta = doc.get_or_insert_map(ROOT_META);
        let authors = doc.get_or_insert_map(ROOT_AUTHORS);
        Self {
            doc,
            body,
            fm,
            fm0,
            meta,
            authors,
        }
    }

    /// The hub creates a lineage from the stored file in one transaction (3.2), in this order:
    /// `meta` (`v`, `noteId`, `lineage`, `epoch`), `fm0.prefix`, every raw entry of the prefix in
    /// file order, then the body. Guests never call this.
    ///
    /// # Errors
    /// `BadEpoch` for epoch 0.
    pub fn create_lineage(
        file: &str,
        info: &LineageInfo,
        client_id: Option<u64>,
    ) -> Result<Self, ModelError> {
        if info.epoch < 1 {
            return Err(ModelError::BadEpoch);
        }
        let (prefix, body) = split_prefix(file);
        let entries = fm_of_prefix(&prefix).unwrap_or_default();
        let this = Self::new(client_id);
        {
            let mut txn = this.doc.transact_mut_with(ORIGIN_HUB);
            this.meta.insert(&mut txn, "v", DOC_MODEL_VERSION);
            this.meta.insert(&mut txn, "noteId", info.note_id.as_str());
            this.meta.insert(&mut txn, "lineage", info.lineage.as_str());
            this.meta.insert(&mut txn, "epoch", info.epoch.to_string());
            this.fm0.insert(&mut txn, "prefix", prefix);
            for (k, raw) in entries {
                this.fm.insert(&mut txn, k, raw);
            }
            if !body.is_empty() {
                this.body.insert(&mut txn, 0, &body);
            }
        }
        Ok(this)
    }

    /// A replica loaded from an encoded state (a persisted doc, or a probe copy).
    ///
    /// # Errors
    /// `Malformed` / `Apply` when the state does not decode or apply.
    pub fn from_state(
        state: &[u8],
        client_id: Option<u64>,
        origin: &str,
    ) -> Result<Self, ModelError> {
        let this = Self::new(client_id);
        this.apply_update(state, origin)?;
        Ok(this)
    }

    #[must_use]
    pub fn doc(&self) -> &Doc {
        &self.doc
    }

    #[must_use]
    pub fn body_ref(&self) -> &TextRef {
        &self.body
    }

    #[must_use]
    pub fn fm_ref(&self) -> &MapRef {
        &self.fm
    }

    #[must_use]
    pub fn meta_ref(&self) -> &MapRef {
        &self.meta
    }

    #[must_use]
    pub fn client_id(&self) -> u64 {
        self.doc.client_id().get()
    }

    /// Applies a v1 update with the given origin.
    ///
    /// # Errors
    /// `Malformed` / `Apply`.
    pub fn apply_update(&self, update: &[u8], origin: &str) -> Result<(), ModelError> {
        let u = Update::decode_v1(update).map_err(|e| ModelError::Malformed(e.to_string()))?;
        let mut txn = self.doc.transact_mut_with(origin);
        txn.apply_update(u)
            .map_err(|e| ModelError::Apply(e.to_string()))
    }

    /// Whether integrated updates wait for missing dependencies (pending structs or deletes).
    #[must_use]
    pub fn has_pending(&self) -> bool {
        self.doc.transact().has_missing_updates()
    }

    #[must_use]
    pub fn state_vector(&self) -> StateVector {
        self.doc.transact().state_vector()
    }

    /// State vector and delete set: equal snapshots mean equal content.
    #[must_use]
    pub fn snapshot(&self) -> Snapshot {
        self.doc.transact().snapshot()
    }

    /// `encodeStateAsUpdate` (v1).
    #[must_use]
    pub fn encode_state_v1(&self) -> Vec<u8> {
        self.doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default())
    }

    /// The update a replica with state vector `sv` is missing.
    #[must_use]
    pub fn encode_diff_v1(&self, sv: &StateVector) -> Vec<u8> {
        self.doc.transact().encode_diff_v1(sv)
    }

    /// The body text of the replica.
    #[must_use]
    pub fn body(&self) -> String {
        self.body.get_string(&self.doc.transact())
    }

    /// The body as UTF-16 code units.
    #[must_use]
    pub fn body_units(&self) -> Vec<u16> {
        self.body().encode_utf16().collect()
    }

    /// The prefix the lineage started from (`fm0.prefix`), `""` before the replica has synced.
    #[must_use]
    pub fn prefix0(&self) -> String {
        out_string(self.fm0.get(&self.doc.transact(), "prefix")).unwrap_or_default()
    }

    /// The current frontmatter key map (only string values count).
    #[must_use]
    pub fn read_fm(&self) -> FmMap {
        let txn = self.doc.transact();
        self.fm
            .iter(&txn)
            .filter_map(|(k, v)| match v {
                Out::Any(Any::String(s)) => Some((k.to_string(), s.to_string())),
                _ => None,
            })
            .collect()
    }

    /// The lineage stored in `meta`, or `None` when the replica has not received it (or it is
    /// malformed).
    #[must_use]
    pub fn read_lineage(&self) -> Option<LineageInfo> {
        let txn = self.doc.transact();
        let note_id = out_string(self.meta.get(&txn, "noteId"))?;
        let lineage = out_string(self.meta.get(&txn, "lineage"))?;
        let epoch = out_string(self.meta.get(&txn, "epoch"))?;
        if !is_epoch(&epoch) {
            return None;
        }
        Some(LineageInfo {
            note_id,
            lineage,
            epoch: epoch.parse().ok()?,
        })
    }

    /// The exact file text of this replica (4.1). Equal on every replica after sync.
    #[must_use]
    pub fn materialize(&self) -> String {
        materialize_text(&self.prefix0(), &self.read_fm(), &self.body())
    }

    /// The current prefix (BOM + frontmatter) of this replica.
    #[must_use]
    pub fn materialized_prefix(&self) -> String {
        materialize_prefix(&self.prefix0(), &self.read_fm())
    }

    /// Runs `f` in one transaction with `origin` and returns the encoded update, or `None` when
    /// the transaction changed nothing.
    pub fn transact(
        &self,
        origin: &str,
        f: impl FnOnce(&Self, &mut TransactionMut),
    ) -> Option<Vec<u8>> {
        let before = self.snapshot();
        let update = {
            let mut txn = self.doc.transact_mut_with(origin);
            f(self, &mut txn);
            txn.encode_update_v1()
        };
        (self.snapshot() != before).then_some(update)
    }

    /// Inserts body text at a UTF-16 position (one transaction).
    ///
    /// # Errors
    /// `Boundary` when `index` is inside a surrogate pair, between CR and LF, or out of range:
    /// a correct client never sends such an edit, and yrs cannot represent a split pair.
    pub fn insert_body(
        &self,
        index: u32,
        text: &str,
        origin: &str,
    ) -> Result<Option<Vec<u8>>, ModelError> {
        check_boundary(&self.body_units(), index as usize).map_err(ModelError::Boundary)?;
        Ok(self.transact(origin, |d, txn| d.body.insert(txn, index, text)))
    }

    /// Deletes `len` UTF-16 units of body text at `index` (one transaction).
    ///
    /// # Errors
    /// `Boundary` when either end is not a valid edit boundary.
    pub fn delete_body(
        &self,
        index: u32,
        len: u32,
        origin: &str,
    ) -> Result<Option<Vec<u8>>, ModelError> {
        let units = self.body_units();
        check_boundary(&units, index as usize).map_err(ModelError::Boundary)?;
        check_boundary(&units, index as usize + len as usize).map_err(ModelError::Boundary)?;
        Ok(self.transact(origin, |d, txn| d.body.remove_range(txn, index, len)))
    }

    /// Replaces a body range inside a transaction (positions already checked by the caller).
    pub fn splice_body(&self, txn: &mut TransactionMut, index: u32, delete: u32, insert: &str) {
        if delete > 0 {
            self.body.remove_range(txn, index, delete);
        }
        if !insert.is_empty() {
            self.body.insert(txn, index, insert);
        }
    }

    /// Sets (`Some`) or deletes (`None`) one `fm` key inside a transaction, unchecked.
    pub fn write_fm(&self, txn: &mut TransactionMut, key: &str, raw: Option<&str>) {
        match raw {
            Some(v) => {
                self.fm.insert(txn, key, v);
            }
            None => {
                self.fm.remove(txn, key);
            }
        }
    }

    /// Sets the prefix by per-key changes in one transaction (4.4): a writer computes the new
    /// prefix with the core frontmatter edit on the materialized text and passes it here. Returns
    /// `false` and changes nothing when the prefix cannot be expressed per key.
    #[must_use]
    pub fn set_prefix(&self, prefix: &str, origin: &str) -> (bool, Option<Vec<u8>>) {
        match fm_for_prefix(&self.prefix0(), prefix) {
            None => (false, None),
            Some(next) => (true, self.apply_fm(&next, origin)),
        }
    }

    /// Makes `fm` equal to `next`, touching only keys whose raw value differs.
    #[must_use]
    pub fn apply_fm(&self, next: &FmMap, origin: &str) -> Option<Vec<u8>> {
        let (removed, changed) = self.fm_changes(next);
        if removed.is_empty() && changed.is_empty() {
            return None;
        }
        self.transact(origin, |d, txn| d.write_fm_changes(txn, &removed, &changed))
    }

    /// The keys to delete and the keys to set to make `fm` equal to `next`.
    #[must_use]
    pub fn fm_changes(&self, next: &FmMap) -> (Vec<String>, Vec<(String, String)>) {
        let txn = self.doc.transact();
        let removed: Vec<String> = self
            .fm
            .keys(&txn)
            .filter(|k| !next.contains_key(*k))
            .map(str::to_string)
            .collect();
        drop(txn);
        let current = self.read_fm();
        let changed: Vec<(String, String)> = next
            .iter()
            .filter(|(k, raw)| current.get(*k) != Some(*raw))
            .map(|(k, raw)| (k.clone(), raw.clone()))
            .collect();
        (removed, changed)
    }

    /// Applies `fm_changes` inside a transaction.
    pub fn write_fm_changes(
        &self,
        txn: &mut TransactionMut,
        removed: &[String],
        changed: &[(String, String)],
    ) {
        for k in removed {
            self.fm.remove(txn, k);
        }
        for (k, raw) in changed {
            self.fm.insert(txn, k.as_str(), raw.as_str());
        }
    }

    /// Records the identity of a client the first time the hub applies one of its updates (3.1).
    /// Hub only; an existing stamp is never replaced. Returns the update when a stamp was written.
    #[must_use]
    pub fn stamp_author(&self, client_id: u64, author: &AuthorStamp) -> Option<Vec<u8>> {
        let key = client_id.to_string();
        if self.authors.contains_key(&self.doc.transact(), &key) {
            return None;
        }
        let mut m: HashMap<String, Any> = HashMap::new();
        m.insert(
            "deviceId".to_string(),
            Any::String(Arc::from(author.device_id.as_str())),
        );
        m.insert(
            "name".to_string(),
            Any::String(Arc::from(author.name.as_str())),
        );
        self.transact(ORIGIN_HUB, |d, txn| {
            d.authors.insert(txn, key, Any::Map(Arc::new(m)));
        })
    }

    /// Hub-stamped identities by Yjs client id.
    #[must_use]
    pub fn read_authors(&self) -> BTreeMap<u64, AuthorStamp> {
        let txn = self.doc.transact();
        let mut out = BTreeMap::new();
        for (k, v) in self.authors.iter(&txn) {
            let Ok(client) = k.parse::<u64>() else {
                continue;
            };
            if let Out::Any(Any::Map(m)) = v
                && let (Some(Any::String(device_id)), Some(Any::String(name))) =
                    (m.get("deviceId"), m.get("name"))
            {
                out.insert(
                    client,
                    AuthorStamp {
                        device_id: device_id.to_string(),
                        name: name.to_string(),
                    },
                );
            }
        }
        out
    }

    /// JSON of the roots only the hub writes (`fm0`, `meta`, `authors`), for comparisons.
    fn hub_only_state(&self) -> Vec<Any> {
        let txn = self.doc.transact();
        vec![
            self.fm0.to_json(&txn),
            self.meta.to_json(&txn),
            self.authors.to_json(&txn),
        ]
    }

    /// Names of the root types present in the document store.
    #[must_use]
    pub fn root_names(&self) -> Vec<String> {
        let txn = self.doc.transact();
        txn.root_refs().map(|(name, _)| name.to_string()).collect()
    }

    /// Whether the body holds only plain text (no embeds, nested types or formatting).
    fn body_is_plain_text(&self) -> bool {
        let txn = self.doc.transact();
        // Other countable content (`Any`, binary) takes positions in the text but appears in
        // neither its string nor its diff.
        let units = self.body.get_string(&txn).encode_utf16().count();
        if self.body.len(&txn) as usize != units {
            return false;
        }
        self.body.diff(&txn, YChange::identity).iter().all(|d| {
            matches!(d.insert, Out::Any(Any::String(_)))
                && d.attributes.as_ref().is_none_or(|a| a.is_empty())
        })
    }
}

/// Checks a guest update before the hub applies it (5.4). It is applied to a probe copy, never to
/// `doc`. The checks run in a fixed order: malformed, incomplete, hub-only, invalid-content,
/// split-character, invalid-frontmatter. An explicit split of a surrogate pair is found before the
/// probe (yrs cannot integrate it) and reported as `split-character` right away.
///
/// # Errors
/// The first rule the update breaks.
pub fn check_guest_update(doc: &NoteDoc, update: &[u8]) -> Result<(), UpdateRefusal> {
    let scan = scan_update(update).map_err(|_| UpdateRefusal::Malformed)?;
    let split = scan
        .explicit_split(doc)
        .map_err(|_| UpdateRefusal::Malformed)?;
    if split == Some(Split::SurrogatePair) {
        return Err(UpdateRefusal::SplitCharacter);
    }
    let probe = NoteDoc::from_state(&doc.encode_state_v1(), None, ORIGIN_REMOTE)
        .map_err(|_| UpdateRefusal::Malformed)?;
    let hub_only_before = probe.hub_only_state();
    probe
        .apply_update(update, ORIGIN_REMOTE)
        .map_err(|_| UpdateRefusal::Malformed)?;
    if probe.has_pending() {
        return Err(UpdateRefusal::Incomplete);
    }
    if probe
        .root_names()
        .iter()
        .any(|n| !ROOT_NAMES.contains(&n.as_str()))
        || probe.hub_only_state() != hub_only_before
    {
        return Err(UpdateRefusal::HubOnly);
    }
    if !probe.body_is_plain_text() {
        return Err(UpdateRefusal::InvalidContent);
    }
    let before = count_replacement_chars(&doc.body());
    let after = count_replacement_chars(&probe.body());
    if split.is_some() || after > before + scan.inserted_replacement_chars() {
        return Err(UpdateRefusal::SplitCharacter);
    }

    let fm_before = doc.read_fm();
    let txn = probe.doc.transact();
    let mut fm_changed = probe.fm.len(&txn) != doc.fm.len(&doc.doc.transact());
    for (k, v) in probe.fm.iter(&txn) {
        let Out::Any(Any::String(v)) = v else {
            return Err(UpdateRefusal::InvalidFrontmatter);
        };
        if fm_before.get(k).map(String::as_str) == Some(&*v) {
            continue;
        }
        fm_changed = true;
        if !is_valid_fm_raw(k, &v) {
            return Err(UpdateRefusal::InvalidFrontmatter);
        }
    }
    drop(txn);
    if fm_changed {
        let prefix0 = probe.prefix0();
        if fm_of_prefix(&prefix0).is_none() {
            return Err(UpdateRefusal::InvalidFrontmatter);
        }
        let fm = probe.read_fm();
        if fm_for_prefix(&prefix0, &materialize_prefix(&prefix0, &fm)).as_ref() != Some(&fm) {
            return Err(UpdateRefusal::InvalidFrontmatter);
        }
    }
    Ok(())
}
