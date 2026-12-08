//! Native host of the Postapad relay: an axum WebSocket server around `postapad-relay-core`.
//!
//! The core decides everything; this crate only carries frames, keeps the timer and reads the config.
//! It never logs payloads, room codes, tokens or addresses.
#![forbid(unsafe_code)]

pub mod cli;
pub mod config;
pub mod entropy;
pub mod host;
pub mod server;

pub use config::{ConfigError, Settings};
pub use server::{build, serve};
