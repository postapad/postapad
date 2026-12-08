//! Sans-IO core of the Postapad relay (see `docs/PROTOCOL.md` and the M6 design, section 4).
//!
//! The core is a deterministic state machine. It performs no I/O, spawns nothing, reads no clock and
//! draws no randomness by itself:
//!
//! - **Time** is an input. Every entry point takes `now` in milliseconds on one monotonic relay clock.
//!   Time limits are enforced when [`Relay::tick`] runs (from a timer on native hosts, from a Durable
//!   Object alarm on Cloudflare); [`Relay::next_deadline`] says when the next tick is due.
//! - **Randomness** comes from an [`Entropy`] value the host provides (session ids, resume tokens,
//!   nameplates). Tests use [`SeededEntropy`], which is not secure.
//! - **I/O** is a list of [`Output`] values returned from each call; the host performs them.
//!
//! Hosts drive it with five calls: [`Relay::connect`], [`Relay::on_text`], [`Relay::on_binary`],
//! [`Relay::on_disconnect`] and [`Relay::tick`]. After an [`Output::Close`] for a connection the core has
//! already forgotten it; later input for that connection is ignored.
//!
//! Privacy: signal bodies and forwarder payloads are never parsed, copied beyond delivery,
//! printed or compared; `Body` has a redacted `Debug`, and this crate has no logging at all.
//!
//! State (`State`) is plain serde data (maps keyed by strings or integers) so a host may persist it:
//! per-connection state in a socket attachment (16 KiB on Cloudflare) and the rest in `SQLite`. A
//! per-connection `Conn` is small (a few hundred bytes plus its reply cache, capped at
//! [`REPLY_CACHE_MAX`] entries).
//!
//! # Decisions on points the protocol leaves open
//!
//! - **Reply dedup key.** Requests that belong to a room (`signal`, `close-nameplate`) are remembered
//!   per *seat* (room and peer id) as well as per connection, so a request retried after the client
//!   reconnected and resumed is answered from the cache and a `signal` is never delivered twice.
//!   Requests with no room (`ping`, `allocate`, `join`, `leave`) are remembered per *connection* only.
//!   Only success replies are remembered, at most [`REPLY_CACHE_MAX`] per scope, for `Config::dedup_ms`.
//!   A `join` repeated with the id of the join that made a seat reclaims that seat (the first reply
//!   may have been lost, and the client then has no resume token). `leave` is idempotent and always
//!   acknowledged.
//! - **Queue drop order.** Signals queued for an away seat are dropped oldest first: entries older than
//!   `queue_max_age_ms` are purged first, then the oldest entry when the queue is full.
//! - **Resume.** A valid token reclaims the seat even while the old connection looks alive (the old one
//!   is closed as `Replaced`). Every `joined` carries a fresh token; the previous token stops working.
//! - **Capacity limits.** A full table of nameplates or of rooms answers `rate-limited` with a wait.
//! - **Forwarder.** Frames to an away peer are dropped without error or charge (no queue, no acks).
#![forbid(unsafe_code)]

mod auth;
mod bucket;
mod config;
mod nameplate;
mod relay;

pub use auth::{Auth, AuthDecision, PublicAuth, TokenAuth, hash_token};
pub use bucket::Bucket;
pub use config::{Config, Entropy, ForwardConfig, SeededEntropy};
pub use nameplate::{NameplateStatus, Nameplates};
pub use relay::{
    CloseReason, ConnId, IPV6_PREFIX_BITS, IpKey, Millis, Output, REPLY_CACHE_MAX, Relay,
    SEEN_MARK_MS, State, Stats,
};
