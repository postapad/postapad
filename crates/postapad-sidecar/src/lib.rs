//! Sidecar process protocol for Postapad: framing, typed frames, dispatch and the serve loop.
//!
//! The vault itself sits behind the [`Engine`] trait, so this crate never touches the disk.
#![forbid(unsafe_code)]

pub mod base64;
pub mod engine;
pub mod framing;
pub mod log;
pub mod params;
pub mod protocol;
pub mod server;
pub mod vault_engine;

pub use engine::{CallCtx, CancelFlag, Engine, HelloInfo, NullEngine, Snapshot};
pub use params::Params;
pub use protocol::{OutFrame, RequestFrame, WireError, WireEvent};
pub use server::{
    DIRECT_CONN, DirectResult, ExtensionFactory, HostExtension, ServeConfig, WriterHandle, serve,
};
pub use vault_engine::VaultEngine;
