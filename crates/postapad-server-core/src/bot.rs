//! The messenger inbox on this server (feature `bot`; contract: `docs/INBOX.md`).
//!
//! `server.toml` gets an optional `[bot]` table (see [`BotConfig`]). With it, the server runs a bot host:
//! [`router`] serves the `/v1/inbox/` API next to the server's own routes (merge it into the same axum
//! router, behind the same listener), and [`run`] starts the Telegram polling and the maintenance timer.

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;

use axum::Router;
use axum::http::HeaderMap;
use postapad_bot_core::{BotConfig, Host, HttpBotApi, RouterOptions};
use serde::Deserialize;
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::config::{ConfigError, ServerConfig};
use crate::net::{Server, limits};
use crate::{Error, Result};

pub use postapad_bot_core;

#[derive(Deserialize)]
struct Doc {
    bot: Option<BotConfig>,
}

/// Reads the `[bot]` table of a `server.toml`. `None`: the server runs without a bot.
///
/// # Errors
/// The text is not valid TOML, `bot.token` is empty, or `bot.api_base` is plain http to a non-loopback host.
pub fn parse_config(text: &str) -> Result<Option<BotConfig>> {
    let doc: Doc = toml::from_str(text)
        .map_err(|e| Error::Config(ConfigError::Parse(e.message().to_string())))?;
    match doc.bot {
        Some(b) if b.token.trim().is_empty() => Err(Error::Config(ConfigError::Invalid(
            "bot.token",
            "the Telegram bot token must not be empty",
        ))),
        Some(b) => b
            .validate()
            .map(|()| Some(b))
            .map_err(|m| Error::Config(ConfigError::Invalid("bot.api_base", m))),
        None => Ok(None),
    }
}

/// The client address the inbox limits count: the connecting address, or when that is a trusted proxy
/// (`server.trusted_proxies`) the last forwarded address that is not itself a trusted proxy.
fn client_ip(config: &ServerConfig, headers: &HeaderMap, peer: Option<SocketAddr>) -> String {
    let Some(peer) = peer.map(|a| a.ip()) else {
        return "unknown".to_owned();
    };
    let trusted = |ip: IpAddr| config.trusted_proxies.iter().any(|n| n.contains(ip));
    if !trusted(peer) {
        return peer.to_string();
    }
    let hops: Vec<&str> = headers
        .get_all("x-forwarded-for")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(str::trim)
        .collect();
    for hop in hops.into_iter().rev() {
        let ip = hop
            .parse::<IpAddr>()
            .ok()
            .or_else(|| hop.parse::<SocketAddr>().ok().map(|a| a.ip()));
        match ip {
            Some(ip) if trusted(ip) => {}
            Some(ip) => return ip.to_string(),
            None => break,
        }
    }
    peer.to_string()
}

/// The `/v1/inbox/` routes of `host`, to merge into `server`'s router. Serve the result with
/// `into_make_service_with_connect_info::<SocketAddr>()` so the per-address limits see the client. Every open
/// live socket counts against the same per-address and total connection limits as the server's own links.
pub fn router(server: &Server, host: Host) -> Router {
    let config = server.config().clone();
    let client_ip: postapad_bot_core::ClientIp = Arc::new(move |h, p| client_ip(&config, h, p));
    let shared = server.shared().clone();
    let socket_slot: postapad_bot_core::SocketSlot = Arc::new(move |headers, peer| {
        // Without a connecting address (not served with connect info) the socket cannot be attributed.
        let ip = shared.client_ip(peer?.ip(), headers);
        let slot = limits::take_slot(&shared, ip)?;
        Some(Box::new(slot) as Box<dyn std::any::Any + Send>)
    });
    postapad_bot_core::router(
        host,
        RouterOptions {
            client_ip,
            socket_slot: Some(socket_slot),
        },
    )
}

/// A running bot host: the Telegram polling and the maintenance timer.
pub struct BotTasks {
    stop: watch::Sender<bool>,
    tasks: Vec<JoinHandle<()>>,
}

impl BotTasks {
    /// Stops both tasks and waits for them.
    pub async fn shutdown(self) {
        let _ = self.stop.send(true);
        for t in self.tasks {
            let _ = t.await;
        }
    }
}

/// Starts the Telegram polling and the sweeper for `host` on the current tokio runtime.
#[must_use]
pub fn run(host: &Host) -> BotTasks {
    let cfg = host.config();
    let api = Arc::new(HttpBotApi::new(&cfg.api_base, &cfg.token));
    let (stop, rx) = watch::channel(false);
    let tasks = vec![
        tokio::spawn(postapad_bot_core::run_poller(host.clone(), api, rx.clone())),
        tokio::spawn(postapad_bot_core::run_sweeper(host.clone(), rx)),
    ];
    BotTasks { stop, tasks }
}
