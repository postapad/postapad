//! Line diff and line three-way merge: the Rust twin of `packages/core/src/revisions/diff.ts` and
//! `packages/core/src/merge/diff3.ts` (docs/GIT-SYNC.md section 5.3, docs/SYNC.md sections 6.2 and
//! 8). Lines keep their own line ending, so untouched lines stay byte-exact; nothing is ever
//! normalized and no conflict markers are produced.

pub mod diff;
pub mod diff3;

pub use diff::{DEFAULT_MAX_EDITS, DiffKind, DiffLine, LineDiff, diff_lines, lines_with_endings};
pub use diff3::diff3_merge;
