//! The standalone bot host: reads one config file, serves the bot-core `/v1/inbox/` router and runs the
//! Telegram polling. It holds no vault code and no notes; see `docs/INBOX.md` in the Postapad repository.
//!
//! The config is a TOML file with the `[bot]` table of `server.example.toml` and an optional `[server]`
//! table (`bind`, `trusted_proxies`). The bot token may come from the `POSTAPAD_BOT_TOKEN` variable instead
//! of the file. Nothing here logs message text, envelopes, keys or the token.
#![forbid(unsafe_code)]
#![allow(clippy::missing_errors_doc)]

use std::fmt;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::http::HeaderMap;
use postapad_bot_core::{BotConfig, ClientIp, Host, HttpBotApi, RouterOptions};
use serde::Deserialize;
use tokio::sync::watch;

/// The default listen address: loopback only, so a reverse proxy or Tailscale is the way in.
pub const DEFAULT_BIND: &str = "127.0.0.1:8788";

/// A config problem. Messages never contain the token.
#[derive(Debug)]
pub struct ConfigError(pub String);

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ConfigError {}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct RawServer {
    bind: Option<String>,
    trusted_proxies: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct Doc {
    #[serde(default)]
    server: RawServer,
    bot: Option<BotConfig>,
}

/// An address or a CIDR range (`172.29.80.0/24`, `::1`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Net {
    addr: IpAddr,
    prefix: u8,
}

impl Net {
    pub fn parse(text: &str) -> Result<Net, ConfigError> {
        let bad = || {
            ConfigError(format!(
                "server.trusted_proxies: not an address or range: {text}"
            ))
        };
        let (a, p) = text
            .split_once('/')
            .map_or((text, None), |(a, p)| (a, Some(p)));
        let addr: IpAddr = a.trim().parse().map_err(|_| bad())?;
        let max = if addr.is_ipv4() { 32 } else { 128 };
        let prefix = match p {
            None => max,
            Some(p) => p.trim().parse::<u8>().map_err(|_| bad())?,
        };
        if prefix > max {
            return Err(bad());
        }
        Ok(Net { addr, prefix })
    }

    #[must_use]
    pub fn contains(&self, ip: IpAddr) -> bool {
        fn bits(ip: IpAddr) -> u128 {
            match ip {
                IpAddr::V4(v) => u128::from(u32::from(v)),
                IpAddr::V6(v) => u128::from(v),
            }
        }
        let (width, same) = match (self.addr, ip) {
            (IpAddr::V4(_), IpAddr::V4(_)) => (32, true),
            (IpAddr::V6(_), IpAddr::V6(_)) => (128, true),
            _ => (0, false),
        };
        if !same {
            return false;
        }
        let shift = u32::from(width - self.prefix);
        shift >= 128 || bits(self.addr) >> shift == bits(ip) >> shift
    }
}

/// Everything the binary needs to run.
#[derive(Debug)]
pub struct Settings {
    pub bind: SocketAddr,
    pub trusted_proxies: Vec<Net>,
    pub bot: BotConfig,
}

/// Reads the config text. `env_token` (from `POSTAPAD_BOT_TOKEN`) replaces `bot.token`; `state_dir` is where
/// `state.json` goes when `bot.state_path` is not set.
pub fn parse_config(
    text: &str,
    env_token: Option<&str>,
    state_dir: &Path,
) -> Result<Settings, ConfigError> {
    let doc: Doc =
        toml::from_str(text).map_err(|e| ConfigError(format!("config: {}", e.message())))?;
    let mut bot = doc
        .bot
        .ok_or_else(|| ConfigError("config: the [bot] table is missing".to_owned()))?;
    if let Some(t) = env_token.filter(|t| !t.trim().is_empty()) {
        t.trim().clone_into(&mut bot.token);
    }
    if bot.token.trim().is_empty() {
        return Err(ConfigError(
            "config: no bot token (set bot.token or POSTAPAD_BOT_TOKEN)".to_owned(),
        ));
    }
    bot.validate()
        .map_err(|m| ConfigError(format!("config: {m}")))?;
    if bot.state_path.is_none() {
        bot.state_path = Some(state_dir.join("state.json"));
    }
    let bind = doc.server.bind.as_deref().unwrap_or(DEFAULT_BIND);
    let bind = bind.parse().map_err(|_| {
        ConfigError("config: server.bind is not an address like 127.0.0.1:8788".to_owned())
    })?;
    let trusted_proxies = doc
        .server
        .trusted_proxies
        .unwrap_or_default()
        .iter()
        .map(|s| Net::parse(s))
        .collect::<Result<_, _>>()?;
    Ok(Settings {
        bind,
        trusted_proxies,
        bot,
    })
}

/// Reads and parses the config file at `path`.
pub fn load(path: &Path, env_token: Option<&str>) -> Result<Settings, ConfigError> {
    let text = std::fs::read_to_string(path)
        .map_err(|e| ConfigError(format!("cannot read {}: {:?}", path.display(), e.kind())))?;
    let dir: PathBuf = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map_or_else(|| PathBuf::from("."), Path::to_path_buf);
    parse_config(&text, env_token, &dir)
}

/// The client address the inbox limits count: the connecting address, or when that is a trusted proxy the
/// last forwarded address that is not itself a trusted proxy.
fn client_ip(proxies: &[Net], headers: &HeaderMap, peer: Option<SocketAddr>) -> String {
    let Some(peer) = peer.map(|a| a.ip()) else {
        return "unknown".to_owned();
    };
    let trusted = |ip: IpAddr| proxies.iter().any(|n| n.contains(ip));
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
        match hop.parse::<IpAddr>() {
            Ok(ip) if trusted(ip) => {}
            Ok(ip) => return ip.to_string(),
            Err(_) => break,
        }
    }
    peer.to_string()
}

/// Serves the inbox API on `listener` and runs the Telegram polling until `shutdown` finishes.
pub async fn serve(
    listener: tokio::net::TcpListener,
    settings: Settings,
    shutdown: impl std::future::Future<Output = ()> + Send + 'static,
) -> std::io::Result<()> {
    let host = Host::new(settings.bot)?;
    let cfg = host.config();
    let api = Arc::new(HttpBotApi::new(&cfg.api_base, &cfg.token));
    let (stop, rx) = watch::channel(false);
    let poller = tokio::spawn(postapad_bot_core::run_poller(host.clone(), api, rx.clone()));
    let sweeper = tokio::spawn(postapad_bot_core::run_sweeper(host.clone(), rx));
    let proxies = settings.trusted_proxies;
    let client_ip: ClientIp = Arc::new(move |h, p| client_ip(&proxies, h, p));
    let app = postapad_bot_core::router(
        host,
        RouterOptions {
            client_ip,
            socket_slot: None,
        },
    );
    let result = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown)
    .await;
    let _ = stop.send(true);
    let _ = poller.await;
    let _ = sweeper.await;
    result
}

/// `postapad-telegram healthcheck`: true when the inbox answers on `bind` (for a container health check).
#[must_use]
pub fn healthcheck(bind: SocketAddr) -> bool {
    use std::io::{Read, Write};
    let addr = if bind.ip().is_unspecified() {
        SocketAddr::new(std::net::Ipv4Addr::LOCALHOST.into(), bind.port())
    } else {
        bind
    };
    let t = std::time::Duration::from_secs(3);
    let Ok(mut s) = std::net::TcpStream::connect_timeout(&addr, t) else {
        return false;
    };
    let _ = s.set_read_timeout(Some(t));
    if s.write_all(b"GET /v1/inbox/info HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut head = [0u8; 12];
    s.read_exact(&mut head).is_ok() && head.starts_with(b"HTTP/1.1 200")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn net_matches_ranges() {
        let n = Net::parse("172.29.80.0/24").unwrap();
        assert!(n.contains("172.29.80.7".parse().unwrap()));
        assert!(!n.contains("172.29.81.7".parse().unwrap()));
        assert!(!n.contains("::1".parse().unwrap()));
        assert!(Net::parse("::1").unwrap().contains("::1".parse().unwrap()));
        assert!(
            Net::parse("0.0.0.0/0")
                .unwrap()
                .contains("9.9.9.9".parse().unwrap())
        );
        assert!(Net::parse("10.0.0.0/33").is_err());
        assert!(Net::parse("nope").is_err());
    }

    #[test]
    fn config_needs_a_token_and_defaults_state_next_to_it() {
        let dir = Path::new("/data");
        assert!(parse_config("[bot]\n", None, dir).is_err());
        assert!(parse_config("[server]\nbind = \"127.0.0.1:1\"\n", Some("t"), dir).is_err());
        let s = parse_config("[bot]\ntoken = \"a\"\nallowed_users = [5]\n", None, dir).unwrap();
        assert_eq!(s.bind.to_string(), DEFAULT_BIND);
        assert_eq!(
            s.bot.state_path.as_deref(),
            Some(Path::new("/data/state.json"))
        );
        let s = parse_config("[bot]\ntoken = \"a\"\n", Some(" b "), dir).unwrap();
        assert_eq!(s.bot.token, "b");
        let plain = "[bot]\ntoken = \"a\"\napi_base = \"http://api.telegram.org\"\n";
        assert!(
            parse_config(plain, None, dir)
                .unwrap_err()
                .to_string()
                .contains("https://")
        );
        assert!(parse_config("[server]\nbogus = 1\n[bot]\ntoken=\"a\"\n", None, dir).is_err());
        assert!(!format!("{s:?}").contains("\"b\""));
    }

    #[test]
    fn forwarded_address_counts_only_behind_a_trusted_proxy() {
        let proxies = [Net::parse("127.0.0.1").unwrap()];
        let mut h = HeaderMap::new();
        h.insert("x-forwarded-for", "203.0.113.9, 127.0.0.1".parse().unwrap());
        let local: SocketAddr = "127.0.0.1:5".parse().unwrap();
        let other: SocketAddr = "198.51.100.2:5".parse().unwrap();
        assert_eq!(client_ip(&proxies, &h, Some(local)), "203.0.113.9");
        assert_eq!(client_ip(&proxies, &h, Some(other)), "198.51.100.2");
        assert_eq!(client_ip(&proxies, &h, None), "unknown");
    }

    #[tokio::test]
    async fn serves_the_inbox_info_and_stops() {
        let dir = tempfile::tempdir().unwrap();
        let text =
            "[bot]\ntoken = \"1:x\"\nusername = \"t_bot\"\napi_base = \"http://127.0.0.1:1\"\n";
        let mut settings = parse_config(text, None, dir.path()).unwrap();
        settings.bind = "127.0.0.1:0".parse().unwrap();
        let listener = tokio::net::TcpListener::bind(settings.bind).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let task = tokio::spawn(serve(listener, settings, async {
            let _ = rx.await;
        }));
        let ok = tokio::task::spawn_blocking(move || healthcheck(addr))
            .await
            .unwrap();
        assert!(ok);
        tx.send(()).unwrap();
        task.await.unwrap().unwrap();
    }
}
