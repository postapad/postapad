//! Per-vault policy: the editing mode (co-edit, exclusive, view) and per-note blocks.
//! Stored in `state/<vault>/policy.json`; the vault's own files are never touched.

use crate::members::{Action, Role};
use crate::{Error, Result, data};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Mode {
    /// Everyone with write access edits at the same time.
    #[default]
    CoEdit,
    /// One editor at a time; the others read (the handover itself is a session concern).
    Exclusive,
    /// Only owners write; the vault is read-only for everyone else.
    View,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Block {
    pub by: String,
    pub at: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultPolicy {
    pub version: u32,
    /// Overrides the server's default mode for this vault.
    pub mode: Option<Mode>,
    /// Blocked notes by note id: writes are refused for everyone but owners.
    pub blocks: BTreeMap<String, Block>,
}

impl VaultPolicy {
    #[must_use]
    pub fn effective_mode(&self, default: Mode) -> Mode {
        self.mode.unwrap_or(default)
    }

    /// Whether `note` is blocked. Note ids compare case-insensitively (they are stored upper case).
    #[must_use]
    pub fn is_blocked(&self, note: &str) -> bool {
        self.blocks.contains_key(&note.to_ascii_uppercase())
    }

    /// Decides whether a member with `role` may use `action` on `note` (None = not note specific).
    /// Reads are never restricted by policy. The role matrix is checked first.
    pub fn check(
        &self,
        role: Role,
        action: Action,
        note: Option<&str>,
        default: Mode,
    ) -> Result<()> {
        if !role.allows(action) {
            return Err(Error::Denied);
        }
        // Owners always write: `view` means "only the owner edits" and blocks stop others' edits
        // (the live-sync hub applies the same rule).
        if matches!(action, Action::Write | Action::Trash) && role != Role::Owner {
            if self.effective_mode(default) == Mode::View {
                return Err(Error::Denied);
            }
            if note.is_some_and(|n| self.is_blocked(n)) {
                return Err(Error::Denied);
            }
        }
        Ok(())
    }
}

/// The policy file of one vault.
#[derive(Debug)]
pub struct PolicyStore {
    path: PathBuf,
    lock: Mutex<()>,
}

impl PolicyStore {
    #[must_use]
    pub fn new(path: PathBuf) -> PolicyStore {
        PolicyStore {
            path,
            lock: Mutex::new(()),
        }
    }

    pub fn load(&self) -> Result<VaultPolicy> {
        let _g = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Ok(data::read_json(&self.path)?.unwrap_or_default())
    }

    fn with(&self, op: impl FnOnce(&mut VaultPolicy) -> Result<()>) -> Result<()> {
        let _g = self
            .lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut p: VaultPolicy = data::read_json(&self.path)?.unwrap_or_default();
        op(&mut p)?;
        p.version = 1;
        data::write_json(&self.path, &p)
    }

    /// Sets the vault's mode override (`None` goes back to the server default).
    pub fn set_mode(&self, mode: Option<Mode>) -> Result<()> {
        self.with(|p| {
            p.mode = mode;
            Ok(())
        })
    }

    pub fn block(&self, note_id: &str, by: &str, now_ms: i64) -> Result<()> {
        let note_id = note_id.to_ascii_uppercase();
        if !data::is_valid_note_id(&note_id) {
            return Err(Error::Invalid("invalid note id"));
        }
        self.with(|p| {
            p.blocks.insert(
                note_id,
                Block {
                    by: by.to_string(),
                    at: now_ms,
                },
            );
            Ok(())
        })
    }

    pub fn unblock(&self, note_id: &str) -> Result<()> {
        self.with(|p| {
            p.blocks.remove(&note_id.to_ascii_uppercase());
            Ok(())
        })
    }
}
