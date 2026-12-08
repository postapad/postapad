//! Import planning for an opened share bundle (`docs/SHARE.md` section 7; Rust twin of
//! `packages/core/src/share/import.ts`). It never overwrites: a note whose id is free is
//! imported, an identical copy of a stored note is skipped, and a different note with a taken id
//! is either kept as a copy with a new id (default) or skipped. There is no "replace" action.

use std::collections::HashMap;
use std::hash::BuildHasher;

use super::bundle::{ShareBundle, sha256_hex};
use super::manifest::ShareItemVerdict;

/// What to do with every conflict (asked once).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ShareConflictChoice {
    #[default]
    KeepBoth,
    Skip,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShareNoteAction {
    /// The id is free: store the note as is.
    Import,
    /// The id is taken by a different note: store a copy under a new id (the caller assigns it).
    ImportCopy,
    /// A stored note (trash included) has exactly these bytes.
    SkipIdentical,
    /// The id is taken by a different note and the user chose to skip.
    SkipConflict,
}

impl ShareNoteAction {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            ShareNoteAction::Import => "import",
            ShareNoteAction::ImportCopy => "import-copy",
            ShareNoteAction::SkipIdentical => "skip-identical",
            ShareNoteAction::SkipConflict => "skip-conflict",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShareAttachmentAction {
    Import,
    ImportCopy,
    /// The note is skipped or refused.
    Skip,
}

impl ShareAttachmentAction {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            ShareAttachmentAction::Import => "import",
            ShareAttachmentAction::ImportCopy => "import-copy",
            ShareAttachmentAction::Skip => "skip",
        }
    }
}

#[derive(Debug, Clone)]
pub struct SharePlannedNote {
    pub path: String,
    /// Upper case.
    pub id: String,
    pub data: Vec<u8>,
    pub action: ShareNoteAction,
}

#[derive(Debug, Clone)]
pub struct SharePlannedAttachment {
    pub path: String,
    /// Upper case; for `ImportCopy` the caller stores it under the copy's new id.
    pub note_id: String,
    /// File name inside the note's attachment folder.
    pub name: String,
    pub data: Vec<u8>,
    pub action: ShareAttachmentAction,
}

/// Which manifest list a refused item is in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShareList {
    Notes,
    Attachments,
    VaultFiles,
}

impl ShareList {
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            ShareList::Notes => "notes",
            ShareList::Attachments => "attachments",
            ShareList::VaultFiles => "vaultFiles",
        }
    }
}

#[derive(Debug, Clone)]
pub struct ShareRefusedItem {
    pub list: ShareList,
    pub path: Option<String>,
    pub verdict: ShareItemVerdict,
}

#[derive(Debug, Clone)]
pub struct ShareImportPlan {
    pub notes: Vec<SharePlannedNote>,
    pub attachments: Vec<SharePlannedAttachment>,
    /// Verified vault files (label definitions): merged by the caller, never written over the
    /// vault's own. `(path, data)`.
    pub vault_files: Vec<(String, Vec<u8>)>,
    pub refused: Vec<ShareRefusedItem>,
    /// Notes whose id is taken by a different note (before the choice is applied).
    pub conflicts: usize,
}

/// Plans the import of an opened bundle. `existing` maps every stored note id (upper case, trash
/// included) to the SHA-256 (lower-case hex) of its stored bytes. Only `ok` items are planned;
/// the rest are listed in `refused`.
#[must_use]
pub fn plan_share_import<S: BuildHasher>(
    bundle: &ShareBundle,
    existing: &HashMap<String, String, S>,
    choice: ShareConflictChoice,
) -> ShareImportPlan {
    let mut refused = Vec::new();
    let mut notes = Vec::new();
    let mut note_action: HashMap<String, ShareNoteAction> = HashMap::new();
    let mut conflicts = 0;
    for it in &bundle.notes {
        let (ShareItemVerdict::Ok, Some(data), Some(path), Some(id)) =
            (it.verdict, &it.data, &it.path, &it.id)
        else {
            if it.verdict != ShareItemVerdict::Ok {
                refused.push(ShareRefusedItem {
                    list: ShareList::Notes,
                    path: it.path.clone(),
                    verdict: it.verdict,
                });
            }
            continue;
        };
        let id = id.to_ascii_uppercase();
        let action = match existing.get(&id) {
            None => ShareNoteAction::Import,
            Some(stored) if *stored == sha256_hex(data) => ShareNoteAction::SkipIdentical,
            Some(_) => {
                conflicts += 1;
                match choice {
                    ShareConflictChoice::KeepBoth => ShareNoteAction::ImportCopy,
                    ShareConflictChoice::Skip => ShareNoteAction::SkipConflict,
                }
            }
        };
        note_action.insert(id.clone(), action);
        notes.push(SharePlannedNote {
            path: path.clone(),
            id,
            data: data.clone(),
            action,
        });
    }
    let mut attachments = Vec::new();
    for it in &bundle.attachments {
        let (ShareItemVerdict::Ok, Some(data), Some(path), Some(note_id)) =
            (it.verdict, &it.data, &it.path, &it.id)
        else {
            if it.verdict != ShareItemVerdict::Ok {
                refused.push(ShareRefusedItem {
                    list: ShareList::Attachments,
                    path: it.path.clone(),
                    verdict: it.verdict,
                });
            }
            continue;
        };
        let note_id = note_id.to_ascii_uppercase();
        let action = match note_action.get(&note_id) {
            Some(ShareNoteAction::Import) => ShareAttachmentAction::Import,
            Some(ShareNoteAction::ImportCopy) => ShareAttachmentAction::ImportCopy,
            _ => ShareAttachmentAction::Skip,
        };
        attachments.push(SharePlannedAttachment {
            path: path.clone(),
            name: path.rsplit('/').next().unwrap_or(path).to_string(),
            note_id,
            data: data.clone(),
            action,
        });
    }
    let mut vault_files = Vec::new();
    for it in &bundle.vault_files {
        if it.verdict != ShareItemVerdict::Ok {
            refused.push(ShareRefusedItem {
                list: ShareList::VaultFiles,
                path: it.path.clone(),
                verdict: it.verdict,
            });
        } else if let (Some(path), Some(data)) = (&it.path, &it.data) {
            vault_files.push((path.clone(), data.clone()));
        }
    }
    ShareImportPlan {
        notes,
        attachments,
        vault_files,
        refused,
        conflicts,
    }
}
