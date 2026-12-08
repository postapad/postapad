//! The seam between the protocol layer and the vault.
//!
//! The server calls [`Engine`] only from its single writer thread, in arrival order, so every call
//! sees all earlier changes. [`Snapshot`] is the read-only part that may run on other threads.

use std::sync::Arc;

use postapad_vault::watch::Batch;
use serde_json::{Value, json};

use crate::params::Params;
use crate::protocol::{
    HelloVault, Limits, OutFrame, VaultState, WatcherState, WireError, WireEvent, code,
};

/// Set by `$cancel`; long read-only calls check it between files.
pub use postapad_vault::api::CancelFlag;

/// Where frames go. Implemented by the server's output channel.
pub(crate) trait FrameSink: Send + Sync {
    fn send(&self, frame: OutFrame);
}

/// Per-request context: collects events in order and reports progress.
///
/// The server writes the collected events before the response of the request, and
/// [`CallCtx::progress`] writes the events so far, then the progress frame.
pub struct CallCtx {
    id: u64,
    conn: u32,
    cancel: CancelFlag,
    pending: Vec<OutFrame>,
    sink: Arc<dyn FrameSink>,
}

impl CallCtx {
    pub(crate) fn new(id: u64, conn: u32, cancel: CancelFlag, sink: Arc<dyn FrameSink>) -> Self {
        Self {
            id,
            conn,
            cancel,
            pending: Vec::new(),
            sink,
        }
    }

    /// Connection whose request is running (`0` for the host).
    #[must_use]
    pub fn conn(&self) -> u32 {
        self.conn
    }

    /// Queues a storage event caused by this request.
    pub fn event(&mut self, event: WireEvent) {
        self.pending.push(OutFrame::Evt {
            cause: self.conn,
            event,
        });
    }

    /// Queues an event with an explicit cause (`0` for something the request merely noticed).
    pub fn event_from(&mut self, cause: u32, event: WireEvent) {
        self.pending.push(OutFrame::Evt { cause, event });
    }

    /// Queues a vault-level status change.
    pub fn status(&mut self, vault: VaultState, watcher: WatcherState) {
        self.pending.push(OutFrame::Status { vault, watcher });
    }

    /// Writes the events queued so far, then a progress frame.
    pub fn progress(&mut self, handled: u64, total: u64) {
        self.flush();
        self.sink.send(OutFrame::Progress {
            id: self.id,
            conn: self.conn,
            handled,
            total,
        });
    }

    /// True once `$cancel` hit this request. Only `verify`, `searchCandidates` and `listForeign`
    /// are ever cancelled.
    #[must_use]
    pub fn is_cancelled(&self) -> bool {
        self.cancel.is_cancelled()
    }

    /// A clone of the cancel flag, for helper threads.
    #[must_use]
    pub fn cancel_flag(&self) -> CancelFlag {
        self.cancel.clone()
    }

    /// The `cancelled` error to return when [`CallCtx::is_cancelled`] is seen.
    #[must_use]
    pub fn cancelled_error() -> WireError {
        WireError::new(code::CANCELLED, "the request was cancelled")
    }

    pub(crate) fn flush(&mut self) {
        for frame in self.pending.drain(..) {
            self.sink.send(frame);
        }
    }
}

/// What `$hello` reports about the open vault.
#[derive(Debug, Clone, PartialEq)]
pub struct HelloInfo {
    pub version: String,
    pub vault: HelloVault,
    /// The capability flags object (`kind`, `persistent`, ... `textSearch`, `foreignFiles`).
    pub capabilities: Value,
    pub limits: Limits,
    pub status: (VaultState, WatcherState),
}

/// Read-only work that may run off the writer thread.
pub trait Snapshot: Send + Sync {
    /// Runs `verify` or `searchCandidates`. Checks `ctx.is_cancelled()` between files and reports
    /// progress through `ctx.progress`.
    ///
    /// # Errors
    /// Any wire error, including `cancelled`.
    fn call(&self, ctx: &mut CallCtx, params: Params) -> Result<Value, WireError>;
}

/// The vault as the protocol sees it. Called only from the writer thread.
pub trait Engine: Send {
    fn hello_info(&self) -> HelloInfo;

    /// A handle for `verify` and `searchCandidates`; taken once before the writer thread starts.
    fn snapshot(&self) -> Arc<dyn Snapshot>;

    /// Runs one request. Events go through `ctx.event` in the order they happened; the server
    /// writes them before the response, also when the call returns an error.
    ///
    /// # Errors
    /// Any wire error.
    fn call(&mut self, ctx: &mut CallCtx, params: Params) -> Result<Value, WireError>;

    /// Reconciles the vault with the disk after the watcher reported changes. Runs on the writer
    /// thread between requests; events go through `ctx.event_from(0, ..)`. The default does
    /// nothing.
    fn reconcile(&mut self, _ctx: &mut CallCtx, _batch: Batch) {}
}

/// An engine with no storage: every storage method answers `unsupported`. Used until a vault is
/// plugged in, and by protocol tests that need a live process.
pub struct NullEngine {
    name: String,
}

impl NullEngine {
    #[must_use]
    pub fn new(vault_name: &str) -> Self {
        Self {
            name: vault_name.to_string(),
        }
    }
}

struct NullSnapshot;

fn unsupported() -> WireError {
    WireError::new(code::UNSUPPORTED, "this sidecar has no storage engine")
}

impl Snapshot for NullSnapshot {
    fn call(&self, _ctx: &mut CallCtx, _params: Params) -> Result<Value, WireError> {
        Err(unsupported())
    }
}

impl Engine for NullEngine {
    fn hello_info(&self) -> HelloInfo {
        HelloInfo {
            version: env!("CARGO_PKG_VERSION").to_string(),
            vault: HelloVault {
                id: "00000000000000000000000000".into(),
                name: self.name.clone(),
                read_only: true,
            },
            capabilities: json!({"kind": "none", "persistent": false, "folders": false, "fileNames": false,
                "blobs": false, "externalChanges": false, "vaultFiles": false, "revisions": false,
                "textSearch": false, "foreignFiles": false, "revisionAuthors": false,
                "revisionBeforeAi": false, "ledger": false,
                "ledgerRead": false}),
            limits: Limits::default(),
            status: (VaultState::ReadOnly, WatcherState::Off),
        }
    }

    fn snapshot(&self) -> Arc<dyn Snapshot> {
        Arc::new(NullSnapshot)
    }

    fn call(&mut self, _ctx: &mut CallCtx, _params: Params) -> Result<Value, WireError> {
        Err(unsupported())
    }
}
