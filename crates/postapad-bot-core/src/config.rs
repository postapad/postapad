//! Host configuration and the injectable clock.

use std::fmt;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde::Deserialize;

/// The `[bot]` settings of a host.
#[derive(Clone, Deserialize)]
#[serde(default)]
pub struct BotConfig {
    /// The Telegram bot token (secret; never printed).
    pub token: String,
    /// The bot's username. Without it the host asks Telegram (`getMe`) when polling starts.
    pub username: Option<String>,
    /// Telegram user ids that may pair. Empty: the one-time code is the only gate.
    pub allowed_users: Vec<i64>,
    /// Reply language when the sender's `language_code` is not Korean: `en` or `ko`.
    pub default_language: String,
    /// Whether devices may upload the note-list cache (plaintext titles).
    pub allow_cache: bool,
    /// Where the host keeps its state (sealed envelopes, pairings). `None`: memory only.
    pub state_path: Option<PathBuf>,
    /// Base URL of the Telegram Bot API.
    pub api_base: String,
    /// Long-poll timeout in seconds.
    pub poll_timeout_secs: u32,
}

impl BotConfig {
    /// Checks the settings that must not be wrong when they are loaded.
    ///
    /// # Errors
    /// `api_base` is not `https://`, and not `http://` to a loopback address either (the bot token would
    /// travel in clear text).
    pub fn validate(&self) -> Result<(), &'static str> {
        const MSG: &str = "bot.api_base must start with https:// (plain http:// is allowed only for localhost, 127.x.x.x or [::1])";
        let base = self.api_base.trim();
        if base.len() >= 8 && base[..8].eq_ignore_ascii_case("https://") {
            return Ok(());
        }
        let Some(rest) = base
            .get(..7)
            .filter(|p| p.eq_ignore_ascii_case("http://"))
            .map(|_| &base[7..])
        else {
            return Err(MSG);
        };
        let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
        if authority.contains('@') {
            return Err(MSG);
        }
        let host = if let Some(v6) = authority.strip_prefix('[') {
            v6.split(']').next().unwrap_or("")
        } else {
            authority.split(':').next().unwrap_or("")
        };
        let loopback = host.eq_ignore_ascii_case("localhost")
            || host
                .parse::<std::net::IpAddr>()
                .is_ok_and(|ip| ip.is_loopback());
        if loopback { Ok(()) } else { Err(MSG) }
    }
}

impl Default for BotConfig {
    fn default() -> Self {
        BotConfig {
            token: String::new(),
            username: None,
            allowed_users: Vec::new(),
            default_language: "en".to_owned(),
            allow_cache: false,
            state_path: None,
            api_base: "https://api.telegram.org".to_owned(),
            poll_timeout_secs: 30,
        }
    }
}

impl fmt::Debug for BotConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BotConfig")
            .field("token", &"***")
            .field("username", &self.username)
            .field("allowed_users", &self.allowed_users)
            .field("default_language", &self.default_language)
            .field("allow_cache", &self.allow_cache)
            .field("state_path", &self.state_path)
            .field("api_base", &self.api_base)
            .field("poll_timeout_secs", &self.poll_timeout_secs)
            .finish()
    }
}

/// Wall-clock source (milliseconds since 1970). Tests move it by hand.
pub trait Clock: Send + Sync {
    fn now_ms(&self) -> u64;
}

/// The system clock.
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_ms(&self) -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
    }
}

/// A clock that only moves when told to.
#[derive(Debug, Default, Clone)]
pub struct ManualClock(Arc<AtomicU64>);

impl ManualClock {
    #[must_use]
    pub fn new(ms: u64) -> ManualClock {
        ManualClock(Arc::new(AtomicU64::new(ms)))
    }

    pub fn advance(&self, ms: u64) {
        self.0.fetch_add(ms, Ordering::SeqCst);
    }
}

impl Clock for ManualClock {
    fn now_ms(&self) -> u64 {
        self.0.load(Ordering::SeqCst)
    }
}

/// Timer settings. They decide only when to try again or give up, never the order of effects.
#[derive(Debug, Clone)]
pub struct Timing {
    /// Host `ping` interval on a stream.
    pub heartbeat: Duration,
    /// How long a new stream may wait before its `auth` frame.
    pub auth_timeout: Duration,
    /// First delay after a failed Telegram call; doubles up to `backoff_max`.
    pub backoff_base: Duration,
    pub backoff_max: Duration,
    /// Attempts to send one reply before giving up (the stored message is kept either way).
    pub reply_attempts: u32,
    /// How often expired items are swept.
    pub sweep: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Timing {
            heartbeat: Duration::from_secs(30),
            auth_timeout: Duration::from_secs(10),
            backoff_base: Duration::from_secs(1),
            backoff_max: Duration::from_secs(60),
            reply_attempts: 4,
            sweep: Duration::from_secs(60),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::BotConfig;

    fn base(s: &str) -> Result<(), &'static str> {
        BotConfig {
            api_base: s.to_owned(),
            ..BotConfig::default()
        }
        .validate()
    }

    #[test]
    fn plain_http_only_for_loopback() {
        for ok in [
            "https://api.telegram.org",
            "https://example.org:8443/x",
            "http://localhost:8081",
            "http://127.0.0.1:9",
            "http://127.1.2.3",
            "http://[::1]:80/bot",
        ] {
            assert!(base(ok).is_ok(), "{ok}");
        }
        for bad in [
            "http://api.telegram.org",
            "http://10.0.0.5:80",
            "http://localhost@evil.example",
            "http://localhost.evil.example",
            "ftp://localhost",
            "api.telegram.org",
            "",
        ] {
            assert!(base(bad).is_err(), "{bad}");
        }
    }
}
