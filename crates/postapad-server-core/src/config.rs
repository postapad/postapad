//! `server.toml`: parsing and validation. Unknown keys are errors, so a typo never silently falls back to a
//! default. URLs live here and nowhere else.

use crate::policy::Mode;
use serde::Deserialize;
use std::fmt;
use std::net::{IpAddr, SocketAddr};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConfigError {
    /// Not valid TOML, a wrong type, or an unknown key.
    Parse(String),
    /// A value is out of range or malformed: `(key, reason)`.
    Invalid(&'static str, &'static str),
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ConfigError::Parse(m) => write!(f, "server.toml: {m}"),
            ConfigError::Invalid(k, why) => write!(f, "server.toml: {k}: {why}"),
        }
    }
}

impl std::error::Error for ConfigError {}

#[derive(Debug, Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct RawConfig {
    #[serde(default)]
    server: RawServer,
    #[serde(default)]
    limits: RawLimits,
    #[serde(default)]
    policy: RawPolicy,
    relay: Option<RawRelay>,
    /// The `[bot]` table belongs to the `bot` feature (`bot::parse_config`); here it is only accepted.
    #[serde(default)]
    #[allow(dead_code)]
    bot: Option<toml::Table>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct RawServer {
    bind: Option<String>,
    public_url: Option<String>,
    trusted_proxies: Option<Vec<String>>,
    allowed_origins: Option<Vec<String>>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct RawLimits {
    max_doc_bytes: Option<u64>,
    max_participants: Option<u32>,
    max_message_bytes: Option<u64>,
    invite_ttl_minutes: Option<u32>,
    max_connections: Option<u32>,
    max_connections_per_ip: Option<u32>,
    max_updates_per_second: Option<u32>,
    invite_attempts_per_hour: Option<u32>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct RawPolicy {
    default_mode: Option<Mode>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawRelay {
    url: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Limits {
    pub max_doc_bytes: u64,
    pub max_participants: u32,
    pub max_message_bytes: u64,
    pub invite_ttl_minutes: u32,
    /// Open WebSocket connections in total.
    pub max_connections: u32,
    /// Open WebSocket connections from one IP address (kept in memory only, never logged).
    pub max_connections_per_ip: u32,
    /// Live-sync updates one connection may send per second.
    pub max_updates_per_second: u32,
    /// Invite connections one IP address may start per hour.
    pub invite_attempts_per_hour: u32,
}

/// An IP address with a prefix length (`10.0.0.0/8`, `fd00::/8`); a bare address is a /32 or /128.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IpNet {
    addr: IpAddr,
    prefix: u8,
}

impl IpNet {
    /// Parses `address` or `address/prefix`.
    #[must_use]
    pub fn parse(s: &str) -> Option<IpNet> {
        let (a, p) = match s.split_once('/') {
            Some((a, p)) => (a, Some(p)),
            None => (s, None),
        };
        let addr: IpAddr = a.trim().parse().ok()?;
        let max = if addr.is_ipv4() { 32 } else { 128 };
        let prefix = match p {
            Some(p) if !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) => p.parse().ok()?,
            Some(_) => return None,
            None => max,
        };
        (prefix <= max).then_some(IpNet { addr, prefix })
    }

    /// Whether `ip` is in this network. An IPv4 address written as IPv6 (`::ffff:a.b.c.d`) counts as
    /// the IPv4 address.
    #[must_use]
    pub fn contains(&self, ip: IpAddr) -> bool {
        let ip = match ip {
            IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(ip, IpAddr::V4),
            v4 @ IpAddr::V4(_) => v4,
        };
        match (self.addr, ip) {
            (IpAddr::V4(n), IpAddr::V4(a)) => {
                let mask = u32::MAX
                    .checked_shl(32 - u32::from(self.prefix))
                    .unwrap_or(0);
                u32::from(n) & mask == u32::from(a) & mask
            }
            (IpAddr::V6(n), IpAddr::V6(a)) => {
                let mask = u128::MAX
                    .checked_shl(128 - u32::from(self.prefix))
                    .unwrap_or(0);
                u128::from(n) & mask == u128::from(a) & mask
            }
            _ => false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerConfig {
    pub bind: SocketAddr,
    pub public_url: Option<String>,
    /// Reverse proxies (TLS terminators) whose `X-Forwarded-For` header names the client address
    /// for the per-address limits. Empty: the connecting address is the client (the default).
    pub trusted_proxies: Vec<IpNet>,
    /// Web origins that may read `/v1/info` from a page and open `/v1/ws` from a page (an upgrade
    /// that carries another `Origin` is refused; clients that send none, such as native apps, are not
    /// affected). `None`: the defaults, see [`ServerConfig::origin_allowed`]. `"*"` allows every origin.
    pub allowed_origins: Option<Vec<String>>,
    pub limits: Limits,
    pub default_mode: Mode,
    pub relay_url: Option<String>,
}

/// The origins of the app itself: the desktop app and the hosted web app (both addresses of its
/// site). Listed by default in `server.allowed_origins`.
pub const DEFAULT_ALLOWED_ORIGINS: [&str; 3] = [
    "app://postapad",
    "https://postapad.isaack.dev",
    "https://postapad.github.io",
];
pub const DEFAULT_BIND: &str = "127.0.0.1:8787";
pub const DEFAULT_MAX_DOC_BYTES: u64 = 8 * 1024 * 1024;

impl Default for ServerConfig {
    fn default() -> Self {
        parse("").expect("empty config is valid")
    }
}

impl ServerConfig {
    /// Anything other than loopback is reachable from other machines; callers show a warning.
    #[must_use]
    pub fn is_loopback(&self) -> bool {
        self.bind.ip().is_loopback()
    }

    /// Whether a page of `origin` (the `Origin` header) may use this server. Without
    /// `server.allowed_origins`: the app's own origins ([`DEFAULT_ALLOWED_ORIGINS`]) and, only while
    /// the server listens on loopback, pages served from `localhost`, `127.0.0.1` or `[::1]` on any
    /// port (development builds and test runs). With it: exactly the listed origins (`"*"`: all).
    #[must_use]
    pub fn origin_allowed(&self, origin: &str) -> bool {
        let o = origin.trim().to_ascii_lowercase();
        match &self.allowed_origins {
            Some(list) => list.iter().any(|a| a == "*" || *a == o),
            None => {
                DEFAULT_ALLOWED_ORIGINS.contains(&o.as_str())
                    || (self.is_loopback() && is_loopback_page_origin(&o))
            }
        }
    }
}

/// Parses and validates the text of a `server.toml`. Missing keys take the documented defaults.
pub fn parse(text: &str) -> Result<ServerConfig, ConfigError> {
    let raw: RawConfig =
        toml::from_str(text).map_err(|e| ConfigError::Parse(e.message().to_string()))?;
    let bind: SocketAddr = raw
        .server
        .bind
        .as_deref()
        .unwrap_or(DEFAULT_BIND)
        .parse()
        .map_err(|_| {
            ConfigError::Invalid("server.bind", "expected host:port with an IP address")
        })?;
    if bind.port() == 0 {
        return Err(ConfigError::Invalid("server.bind", "port must not be 0"));
    }
    let public_url = match raw.server.public_url {
        Some(u) => Some(check_url(
            "server.public_url",
            u,
            &["https://", "http://", "wss://", "ws://"],
        )?),
        None => None,
    };
    let mut trusted_proxies = Vec::new();
    for p in raw.server.trusted_proxies.unwrap_or_default() {
        trusted_proxies.push(IpNet::parse(&p).ok_or(ConfigError::Invalid(
            "server.trusted_proxies",
            "expected an IP address or address/prefix",
        ))?);
    }
    let allowed_origins = match raw.server.allowed_origins {
        Some(list) => {
            let mut out = Vec::new();
            for o in list {
                out.push(check_origin(&o).ok_or(ConfigError::Invalid(
                    "server.allowed_origins",
                    "expected origins like https://example.com (no path), or \"*\"",
                ))?);
            }
            Some(out)
        }
        None => None,
    };
    let relay_url = match raw.relay {
        Some(r) => Some(check_url("relay.url", r.url, &["https://", "wss://"])?),
        None => None,
    };
    let l = raw.limits;
    let limits = Limits {
        max_doc_bytes: in_range(
            "limits.max_doc_bytes",
            l.max_doc_bytes.unwrap_or(DEFAULT_MAX_DOC_BYTES),
            1024,
            256 << 20,
        )?,
        max_participants: u32::try_from(in_range(
            "limits.max_participants",
            u64::from(l.max_participants.unwrap_or(8)),
            1,
            1000,
        )?)
        .unwrap_or(8),
        max_message_bytes: in_range(
            "limits.max_message_bytes",
            l.max_message_bytes.unwrap_or(1 << 20),
            1024,
            64 << 20,
        )?,
        invite_ttl_minutes: u32::try_from(in_range(
            "limits.invite_ttl_minutes",
            u64::from(l.invite_ttl_minutes.unwrap_or(10)),
            1,
            7 * 24 * 60,
        )?)
        .unwrap_or(10),
        max_connections: u32_in_range(
            "limits.max_connections",
            l.max_connections.unwrap_or(256),
            1,
            100_000,
        )?,
        max_connections_per_ip: u32_in_range(
            "limits.max_connections_per_ip",
            l.max_connections_per_ip.unwrap_or(16),
            1,
            10_000,
        )?,
        max_updates_per_second: u32_in_range(
            "limits.max_updates_per_second",
            l.max_updates_per_second.unwrap_or(100),
            1,
            100_000,
        )?,
        invite_attempts_per_hour: u32_in_range(
            "limits.invite_attempts_per_hour",
            l.invite_attempts_per_hour.unwrap_or(20),
            1,
            10_000,
        )?,
    };
    Ok(ServerConfig {
        bind,
        public_url,
        trusted_proxies,
        allowed_origins,
        limits,
        default_mode: raw.policy.default_mode.unwrap_or_default(),
        relay_url,
    })
}

/// `http://localhost[:port]`, `http://127.0.0.1[:port]`, `http://[::1][:port]` (lower case).
fn is_loopback_page_origin(o: &str) -> bool {
    let Some(rest) = o.strip_prefix("http://") else {
        return false;
    };
    for host in ["localhost", "127.0.0.1", "[::1]"] {
        if let Some(tail) = rest.strip_prefix(host) {
            return tail.is_empty()
                || tail
                    .strip_prefix(':')
                    .is_some_and(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
        }
    }
    false
}

/// One entry of `server.allowed_origins`: `scheme://host[:port]` without a path, or `*`.
fn check_origin(o: &str) -> Option<String> {
    let o = o.trim().to_ascii_lowercase();
    if o == "*" {
        return Some(o);
    }
    let (scheme, rest) = o.split_once("://")?;
    let scheme_ok = !scheme.is_empty()
        && scheme.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'+' || b == b'-' || b == b'.'
        });
    let rest_ok = !rest.is_empty()
        && !rest.contains(|c: char| c.is_whitespace() || c.is_control() || "/?#@\\".contains(c));
    (scheme_ok && rest_ok).then_some(o)
}

fn u32_in_range(key: &'static str, v: u32, min: u32, max: u32) -> Result<u32, ConfigError> {
    if (min..=max).contains(&v) {
        Ok(v)
    } else {
        Err(ConfigError::Invalid(key, "out of range"))
    }
}

fn in_range(key: &'static str, v: u64, min: u64, max: u64) -> Result<u64, ConfigError> {
    if (min..=max).contains(&v) {
        Ok(v)
    } else {
        Err(ConfigError::Invalid(key, "out of range"))
    }
}

fn check_url(key: &'static str, url: String, schemes: &[&str]) -> Result<String, ConfigError> {
    let lower = url.to_ascii_lowercase();
    let rest = schemes.iter().find_map(|s| lower.strip_prefix(s));
    match rest {
        None => Err(ConfigError::Invalid(key, "unsupported URL scheme")),
        Some(r) if r.is_empty() || r.starts_with('/') || r.contains(char::is_whitespace) => {
            Err(ConfigError::Invalid(key, "malformed URL"))
        }
        Some(_) => Ok(url),
    }
}
