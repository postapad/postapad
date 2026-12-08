//! Deterministic network fault injection for Postapad tests.
//!
//! * [`SimNet`] is an in-process network on a virtual clock (no sleeping, no threads), so a
//!   seed reproduces the exact same drops, delays, reorderings, duplicates, partitions and
//!   reconnects on any machine at any speed (correctness never depends on timing).
//! * [`Proxy`] is a WebSocket chaos proxy that sits between a client and an upstream `ws://`
//!   server and applies the same seeded fault schedule to real sockets. It is protocol-agnostic:
//!   it only understands WebSocket frames, never payloads, and it logs sizes and timings only
//!   (never note content).
//!
//! Fault profiles live in [`Profile`]; a profile plus a seed fully determines the schedule.
#![forbid(unsafe_code)]

pub mod profile;
pub mod proxy;
pub mod rng;
pub mod schedule;
pub mod simnet;

pub use profile::Profile;
pub use proxy::{Proxy, ProxyConfig, Upstream};
pub use rng::Rng;
pub use schedule::{Fate, Window};
pub use simnet::{Delivery, NodeId, SimNet, Stats};
