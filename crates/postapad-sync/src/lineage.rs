//! Lineages (docs/SYNC.md section 7): which CRDT history a replica belongs to, when a hub starts a
//! new one, and the offline fallback when a guest's lineage is gone (CRDT merge → line diff3 →
//! `Conflict:` copy). Twin of `packages/sync/src/lineage.ts`.

use postapad_core::format::parse_note;
use postapad_core::merge::diff3_merge;
use yrs::StateVector;

use crate::doc::{LineageInfo, NoteDoc, ORIGIN_LOCAL};
use crate::rebase::{RebaseKind, rebase};

/// How a replica that wants to join relates to the hub's current lineage (7.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JoinDecision {
    /// No local state for this note: start from an empty doc and sync.
    Fresh,
    /// Same lineage: exchange state vectors, the CRDT merges.
    Same,
    /// Different lineage: drop the local doc after the fallback merge.
    Changed,
}

/// `compare_lineage` was called with lineages of different notes (a caller bug).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DifferentNote;

/// Lineages compare by id only; the epoch is informative.
///
/// # Errors
/// `DifferentNote` when the note ids differ.
pub fn compare_lineage(
    local: Option<&LineageInfo>,
    hub: &LineageInfo,
) -> Result<JoinDecision, DifferentNote> {
    let Some(local) = local else {
        return Ok(JoinDecision::Fresh);
    };
    if local.note_id != hub.note_id {
        return Err(DifferentNote);
    }
    Ok(if local.lineage == hub.lineage {
        JoinDecision::Same
    } else {
        JoinDecision::Changed
    })
}

/// Epoch of the next lineage of a note: one more than the last one the hub knows, else 1.
#[must_use]
pub fn next_epoch(previous: Option<u64>) -> u64 {
    previous.map_or(1, |p| p + 1)
}

/// Compaction thresholds (7.3).
pub const COMPACT_RATIO: usize = 4;
pub const COMPACT_MIN_BYTES: usize = 256 * 1024;

/// Whether an idle doc (no open session) should be replaced by a new lineage: its encoded state is
/// larger than `COMPACT_RATIO` times the UTF-8 size of the materialized file and larger than
/// `COMPACT_MIN_BYTES`. Checked at session end only.
#[must_use]
pub fn should_compact(encoded_state_bytes: usize, materialized_text: &str) -> bool {
    encoded_state_bytes > COMPACT_MIN_BYTES
        && encoded_state_bytes > COMPACT_RATIO * materialized_text.len()
}

/// File name of a persisted doc (9): `<noteId>.<lineage>.bin`; `None` unless both ids are
/// alphanumeric (no user text and no path characters in file names).
#[must_use]
pub fn ydoc_file_name(note_id: &str, lineage: &str) -> Option<String> {
    let ok = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric());
    (ok(note_id) && ok(lineage)).then(|| format!("{note_id}.{lineage}.bin"))
}

/// Whether a replica with state vector `local` has nothing the hub (state vector `hub`) lacks.
#[must_use]
pub fn is_caught_up(local: &StateVector, hub: &StateVector) -> bool {
    local
        .iter()
        .all(|(client, clock)| *clock <= hub.get(client))
}

/// Persisted guest state for one note (9).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuestRecord {
    pub info: LineageInfo,
    /// Hub the doc belongs to (host vault id or server vault id).
    pub hub: String,
    /// `encodeStateAsUpdate` of the guest doc.
    pub update: Vec<u8>,
    /// Materialized text at the last point the guest was caught up (the fallback base).
    pub base: String,
}

/// Why a fallback merge is a conflict.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConflictReason {
    Overlap,
    Frontmatter,
}

impl ConflictReason {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            ConflictReason::Overlap => "overlap",
            ConflictReason::Frontmatter => "frontmatter",
        }
    }
}

/// Result of the offline fallback merge (8).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FallbackResult {
    /// The guest changed nothing since `base`: take the hub's text.
    Unchanged,
    Clean(String),
    /// Keep the guest's text as a `Conflict:` copy; the note shows the hub's text.
    Conflict(ConflictReason),
}

/// Line diff3 of the guest's text against the hub's, from the guest's last caught-up text.
#[must_use]
pub fn fallback_merge(base: &str, local: &str, remote: &str) -> FallbackResult {
    if local == base || local == remote {
        return FallbackResult::Unchanged;
    }
    let Some(merged) = diff3_merge(base, local, remote) else {
        return FallbackResult::Conflict(ConflictReason::Overlap);
    };
    if let Some(want) = parse_note(remote).id
        && parse_note(&merged).id.as_deref() != Some(want.as_str())
    {
        return FallbackResult::Conflict(ConflictReason::Frontmatter);
    }
    FallbackResult::Clean(merged)
}

/// Applies a clean fallback result to the guest's doc on the hub's new lineage as one `local`
/// transaction. Returns the update, or `None` (nothing changed; treat as a conflict) when the text
/// cannot be expressed on that lineage. `Some(None)` means the text was already there.
#[must_use]
pub fn adopt_fallback(doc: &NoteDoc, text: &str) -> Option<Option<Vec<u8>>> {
    match rebase(doc, text, ORIGIN_LOCAL) {
        Ok(r) if r.kind != RebaseKind::NewLineage => Some(r.update),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn epochs_and_names() {
        assert_eq!(next_epoch(None), 1);
        assert_eq!(next_epoch(Some(4)), 5);
        assert_eq!(
            ydoc_file_name("01JF", "01JG").as_deref(),
            Some("01JF.01JG.bin")
        );
        assert_eq!(ydoc_file_name("../x", "01JG"), None);
    }

    #[test]
    fn compaction_needs_both_thresholds() {
        let text = "가".repeat(100_000);
        assert!(should_compact(1_200_001, &text));
        assert!(!should_compact(1_200_000, &text));
        assert!(!should_compact(256 * 1024, ""));
        assert!(should_compact(256 * 1024 + 1, ""));
    }
}
