//! Rebasing a live note onto a text that changed outside the session (docs/SYNC.md section 6): the
//! file watcher, a git pull, another app, or the offline fallback merge. Body changes become
//! whole-line replacements, frontmatter changes per-key sets; a change the key model cannot
//! express needs a new lineage. Twin of `packages/sync/src/rebase.ts`.

use postapad_core::merge::{DEFAULT_MAX_EDITS, DiffKind, diff_lines};

use crate::doc::NoteDoc;
use crate::materialize::{
    FmMap, fm_map_of_prefix, fm_of_prefix, join_note, materialize_prefix, materialize_text,
    split_prefix,
};
use crate::units::utf16_len;

/// Replace `before[from, to)` with `text`. Offsets are UTF-16 code units of the old body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BodyHunk {
    pub from: u32,
    pub to: u32,
    pub text: String,
}

/// Whole-line hunks that turn `before` into `after` (6.2), in ascending order. Every boundary is a
/// line start, so no hunk splits a `\r\n` or a surrogate pair. Lines keep their exact endings.
#[must_use]
pub fn body_hunks(before: &str, after: &str) -> Vec<BodyHunk> {
    let mut out = Vec::new();
    let mut at = 0u32;
    let mut cur: Option<BodyHunk> = None;
    for l in diff_lines(before, after, DEFAULT_MAX_EDITS).lines {
        let len = utf16_len(l.text);
        match l.kind {
            DiffKind::Same => {
                out.extend(cur.take());
                at += len;
            }
            DiffKind::Del => {
                let h = cur.get_or_insert_with(|| BodyHunk {
                    from: at,
                    to: at,
                    text: String::new(),
                });
                h.to += len;
                at += len;
            }
            DiffKind::Add => {
                cur.get_or_insert_with(|| BodyHunk {
                    from: at,
                    to: at,
                    text: String::new(),
                })
                .text
                .push_str(l.text);
            }
        }
    }
    out.extend(cur);
    out
}

/// What a rebase onto a file needs (6.1).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RebasePlan {
    Same,
    /// `fm` is `None` when the frontmatter keys stay as they are.
    Apply {
        fm: Option<FmMap>,
        body: String,
    },
    NewLineage,
}

/// Plans a rebase of the state (`prefix0`, `fm`, `body`) onto `file`. Pure.
#[must_use]
pub fn plan_rebase(prefix0: &str, fm: &FmMap, body: &str, file: &str) -> RebasePlan {
    if materialize_text(prefix0, fm, body) == file {
        return RebasePlan::Same;
    }
    let (prefix, new_body) = split_prefix(file);
    if join_note(&materialize_prefix(prefix0, fm), &new_body) == file {
        return RebasePlan::Apply {
            fm: None,
            body: new_body,
        };
    }
    if fm_of_prefix(prefix0).is_none() {
        return RebasePlan::NewLineage;
    }
    let Some(next) = fm_map_of_prefix(&prefix) else {
        return RebasePlan::NewLineage;
    };
    if join_note(&materialize_prefix(prefix0, &next), &new_body) != file {
        return RebasePlan::NewLineage;
    }
    RebasePlan::Apply {
        fm: Some(next),
        body: new_body,
    }
}

/// Result kind of `rebase`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RebaseKind {
    Same,
    Applied,
    NewLineage,
}

impl RebaseKind {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            RebaseKind::Same => "same",
            RebaseKind::Applied => "applied",
            RebaseKind::NewLineage => "new-lineage",
        }
    }
}

/// Result of `rebase`: the kind and, when applied, the update to send.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RebaseResult {
    pub kind: RebaseKind,
    pub update: Option<Vec<u8>>,
}

/// The rebase did not reproduce the file text (a bug, never expected). The document was changed;
/// the hub starts a new lineage from the file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RebaseMismatch;

impl std::fmt::Display for RebaseMismatch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("rebase did not reproduce the file text")
    }
}

impl std::error::Error for RebaseMismatch {}

/// Makes `materialize(doc) == file` with one transaction of `origin` (`external` for the hub,
/// `local` for the offline fallback), or returns `new-lineage` and changes nothing.
///
/// # Errors
/// `RebaseMismatch` when the result does not equal `file`.
pub fn rebase(doc: &NoteDoc, file: &str, origin: &str) -> Result<RebaseResult, RebaseMismatch> {
    let old_body = doc.body();
    let (fm, body) = match plan_rebase(&doc.prefix0(), &doc.read_fm(), &old_body, file) {
        RebasePlan::Same => {
            return Ok(RebaseResult {
                kind: RebaseKind::Same,
                update: None,
            });
        }
        RebasePlan::NewLineage => {
            return Ok(RebaseResult {
                kind: RebaseKind::NewLineage,
                update: None,
            });
        }
        RebasePlan::Apply { fm, body } => (fm, body),
    };
    let hunks = body_hunks(&old_body, &body);
    let fm_changes = fm.as_ref().map(|next| doc.fm_changes(next));
    let update = doc.transact(origin, |d, txn| {
        if let Some((removed, changed)) = &fm_changes {
            d.write_fm_changes(txn, removed, changed);
        }
        for h in hunks.iter().rev() {
            d.splice_body(txn, h.from, h.to - h.from, &h.text);
        }
    });
    if doc.materialize() != file {
        return Err(RebaseMismatch);
    }
    Ok(RebaseResult {
        kind: RebaseKind::Applied,
        update,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whole_line_hunks() {
        assert_eq!(
            body_hunks("a\r\n😀b\r\nc", "a\r\n😀B\r\nc"),
            vec![BodyHunk {
                from: 3,
                to: 8,
                text: "😀B\r\n".into()
            }]
        );
        assert_eq!(
            body_hunks("x\n", "x\ny\n"),
            vec![BodyHunk {
                from: 2,
                to: 2,
                text: "y\n".into()
            }]
        );
        assert!(body_hunks("same", "same").is_empty());
    }
}
