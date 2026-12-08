//! Postapad live note sync: the Rust twin of `packages/sync` (spec: `docs/SYNC.md`, shared corpus:
//! `fixtures/sync/`).
//!
//! - `doc`: the note document (`body` text, `fm` key → raw entry, `fm0` start prefix, `meta`,
//!   hub-stamped `authors`) and the hub's guest update checks.
//! - `materialize`: start prefix + key map + body → exact file text.
//! - `rebase`: external file edits as one transaction of whole-line replacements, or a new lineage.
//! - `lineage`: join decisions, epochs, compaction and the offline fallback merge.
//! - `guard`: structural scan of incoming updates (new client ids, explicit splits).
//! - `frames`, `policy`: the `sync`, `awareness` and `policy` channel messages.
//! - `hub`: the sans-IO per-note hub.
#![forbid(unsafe_code)]

pub mod doc;
pub mod frames;
pub mod guard;
pub mod hub;
pub mod lib0;
pub mod lineage;
pub mod materialize;
pub mod policy;
pub mod rebase;
pub mod units;

pub use yrs;

/// Crate name, used by tools that report which sync core is in use.
pub const CRATE_NAME: &str = "postapad-sync";
