//! Folder vault storage for Postapad: a real folder of `.md` files owned by one writer.
//! The contract is `docs/STORAGE.md` (section 7, folder vault on disk) and `docs/SIDECAR.md` (section 12, path confinement).
#![forbid(unsafe_code)]
// Every fallible call returns `VaultError`; the codes per call are those of docs/STORAGE.md, so a per-method
// `# Errors` section would only repeat that document.
#![allow(clippy::missing_errors_doc)]

pub mod api;
mod blobs;
pub mod confine;
pub mod folder;
pub mod ledger;
pub mod read_only;
pub use postapad_core::sha256;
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
pub use read_only::{ListedNote, ReadOnlyVault};

/// Name of this crate, reported by the scaffold smoke test.
pub const CRATE_NAME: &str = "postapad-vault";
