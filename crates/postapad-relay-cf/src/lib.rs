//! Cloudflare host of the Postapad relay.
//!
//! The relay rules live in `postapad-relay-core`, a sans-IO state machine. On Cloudflare one Durable
//! Object (DO) owns one relay. The DO is written in JavaScript (`relay-cf/`) because it must use the
//! WebSocket Hibernation API; this crate is the wasm module it calls. It adds what the core leaves to
//! its host:
//!
//! - **Persistence.** [`Host::snapshot`] is what must survive a restart (seats with their resume
//!   tokens, the connections, the nameplate table, the per-address `allocate` and `join` buckets in
//!   a form that only changes when a token is taken; not timestamps, message buckets, reply caches
//!   or queued signals) as one JSON string, plus the connection counter. The DO stores it
//!   write-behind, a few seconds after it changed and only when it differs from what is stored, and
//!   hands it back on wake. Per-connection clocks live in the socket attachment instead: the
//!   connection id, its opening time and a coarse activity mark ([`Host::seen_mark`], updated at
//!   most once per ten seconds; a few dozen bytes, far below the 16 KiB limit), which the DO hands
//!   back with [`Host::restore_seen`] on wake, so a silent client still reaches its idle limit.
//! - **Configuration.** [`parse_config`] reads the operator's JSON settings and the token hashes.
//! - **Peer addresses.** [`ip_key`] turns the address of a client into the number the core counts
//!   per-IP limits by. The address itself is neither stored nor logged.
//! - **Host calls.** [`Host`] numbers connections, takes the clock as an argument and returns
//!   [`Action`] values for the DO to perform.
//!
//! Frame semantics are those of the core, so this host behaves like the native one. There is no
//! logging in this crate: signal bodies, forwarder payloads, room codes, tokens and addresses
//! are never printed.
#![forbid(unsafe_code)]

mod config;
mod host;
#[cfg(target_arch = "wasm32")]
mod wasm;

pub use config::{ConfigError, build_auth, parse_config};
pub use host::{Action, Host, SnapshotError, ip_key};
