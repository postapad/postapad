//! The bot host of the messenger inbox (`docs/INBOX.md`): a Telegram long-polling client, the pairing and
//! sealed message queue, and the `/v1/inbox/` HTTP and WebSocket API as an axum router that other binaries
//! mount.
//!
//! Message text exists in memory only while a message is parsed and sealed; the state on disk holds sealed
//! envelopes and ids. Nothing here logs message text, envelopes, keys or tokens.
#![forbid(unsafe_code)]
#![allow(clippy::missing_errors_doc)]

pub mod api;
pub mod command;
pub mod config;
pub mod envelope;
pub mod host;
pub mod i18n;
pub mod poller;
pub mod state;
pub mod store;
pub mod telegram;
pub mod util;
mod ws;

pub use api::{ClientIp, RouterOptions, SocketSlot, router};
pub use config::{BotConfig, Clock, ManualClock, SystemClock, Timing};
pub use host::{ApiError, Host};
pub use poller::{run_poller, run_sweeper};
pub use telegram::{BotApi, HttpBotApi};
