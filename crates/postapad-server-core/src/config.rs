//! `server.toml`: parsing and validation. Unknown keys are errors, so a typo never silently falls back to a
//! default. URLs live here and nowhere else.

use crate::policy::Mode;
use serde::Deserialize;
use std::fmt;
use std::net::SocketAddr;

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
}

#[derive(Debug, Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct RawServer {
    bind: Option<String>,
    public_url: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct RawLimits {
    max_doc_bytes: Option<u64>,
    max_participants: Option<u32>,
    max_message_bytes: Option<u64>,
    invite_ttl_minutes: Option<u32>,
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
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerConfig {
    pub bind: SocketAddr,
    pub public_url: Option<String>,
    pub limits: Limits,
    pub default_mode: Mode,
    pub relay_url: Option<String>,
}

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
            u64::from(l.max_participants.unwrap_or(16)),
            1,
            1000,
        )?)
        .unwrap_or(16),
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
    };
    Ok(ServerConfig {
        bind,
        public_url,
        limits,
        default_mode: raw.policy.default_mode.unwrap_or_default(),
        relay_url,
    })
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
