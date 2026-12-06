//! Folder vault storage for Postapad: a real folder of `.md` files owned by one writer.
//! The contract is `docs/desktop/SIDECAR-PROTOCOL.md` (sections 11 and 12) and `docs/STORAGE.md`.
#![forbid(unsafe_code)]
// Every fallible call returns `VaultError`; the codes per call are those of docs/STORAGE.md, so a per-method
// `# Errors` section would only repeat that document.
#![allow(clippy::missing_errors_doc)]

pub mod api;
mod blobs;
pub mod confine;
pub mod folder;
pub mod sha256;
pub mod watch;

#[cfg(test)]
mod attachment_tests;
mod fsops;
mod revisions;
mod scan;
mod scan_index;
#[cfg(test)]
mod tests;

pub use folder::{FolderSnapshot, FolderVault, OpenError, OpenOptions};

/// Name of this crate, reported by the scaffold smoke test.
pub const CRATE_NAME: &str = "postapad-vault";
