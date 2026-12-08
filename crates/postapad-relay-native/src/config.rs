//! Host configuration: a TOML file, with environment variables and command-line flags on top.
//!
//! Every address, origin, limit and credential comes from here; nothing is built in except the
//! protocol defaults of `postapad-relay-core`.

use std::net::SocketAddr;
use std::path::PathBuf;

use postapad_protocol::message::IceServer;
use postapad_relay_core::{Auth, Config as CoreConfig, ForwardConfig, PublicAuth, TokenAuth};
use serde::Deserialize;

/// Why a configuration was rejected. Messages never contain a token or other secret value.
#[derive(Debug, PartialEq, Eq)]
pub struct ConfigError(pub String);

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ConfigError {}

fn err<T>(msg: impl Into<String>) -> Result<T, ConfigError> {
    Err(ConfigError(msg.into()))
}

/// Auth mode of the relay (RL-2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum AuthMode {
    /// No token; rate limits only.
    #[default]
    Public,
    /// `hello` must carry a token whose SHA-256 is in `token_sha256`.
    Token,
}

/// `[auth]` section.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct AuthSection {
    /// `public` or `token`.
    pub mode: AuthMode,
    /// Hex SHA-256 of each allowed token (64 hex characters each). Never the tokens themselves.
    pub token_sha256: Vec<String>,
}

/// `[limits]` section; absent keys keep the protocol defaults.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct LimitsSection {
    pub signal_body: Option<u32>,
    pub room_capacity: Option<u32>,
    pub msg_rate: Option<u32>,
    pub msg_burst: Option<u32>,
    pub idle_ms: Option<u64>,
    pub hello_timeout_ms: Option<u64>,
    pub resume_ms: Option<u64>,
    pub dedup_ms: Option<u64>,
    pub queue_max_msgs: Option<usize>,
    pub queue_max_age_ms: Option<u64>,
    pub nameplate_ttl_ms: Option<u64>,
    pub nameplate_closed_hold_ms: Option<u64>,
    pub max_rooms: Option<usize>,
    pub max_pairing_rooms: Option<usize>,
    pub max_rooms_per_conn: Option<usize>,
    pub max_pairing_rooms_per_conn: Option<usize>,
    pub max_seats_per_ip: Option<u32>,
    pub max_pairing_seats_per_ip: Option<u32>,
    pub max_nameplates_per_conn: Option<u32>,
    pub max_nameplates_per_ip: Option<u32>,
    pub max_queued_total: Option<usize>,
    pub max_sockets_per_ip: Option<u32>,
    pub allocate_per_min: Option<u32>,
    pub allocate_total_per_min: Option<u32>,
    pub allocate_total_from_reserved: Option<u32>,
    pub joins_per_min: Option<u32>,
}

/// `[forward]` section: the opt-in ciphertext forwarder.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct ForwardSection {
    /// Off unless true.
    pub enabled: bool,
    pub payload_max: Option<u32>,
    pub room_day_bytes: Option<u64>,
    pub room_bytes_per_sec: Option<u32>,
    pub ip_day_bytes: Option<u64>,
}

/// One `[[ice]]` entry.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IceEntry {
    pub urls: Vec<String>,
    pub username: Option<String>,
    pub credential: Option<String>,
}

/// `[log]` section.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct LogSection {
    /// `error`, `warn`, `info` or `debug`. Never includes payloads, room codes, tokens or addresses.
    pub level: String,
    /// With the `test-log-all` feature only: file that receives every frame.
    pub log_all_file: Option<PathBuf>,
}

impl Default for LogSection {
    fn default() -> Self {
        Self {
            level: "info".into(),
            log_all_file: None,
        }
    }
}

/// The whole configuration file.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct Settings {
    /// Address to listen on. TLS is the reverse proxy's job.
    pub bind: String,
    /// Browser origins allowed to connect (exact match, for example `https://app.example`). Empty means
    /// any origin: the relay holds no cookies or ambient credentials, so this only limits browser pages.
    /// Connections without an `Origin` header (native clients) are always accepted.
    pub allowed_origins: Vec<String>,
    /// Name of a request header a trusted reverse proxy sets to the client address (for example
    /// `x-forwarded-for`; the last entry is used). Empty means use the socket address. Set it only behind
    /// a proxy that overwrites the header, or per-IP limits can be dodged.
    pub client_ip_header: String,
    /// Outgoing messages queued per connection before a slow reader is dropped.
    pub send_queue: usize,
    pub auth: AuthSection,
    pub limits: LimitsSection,
    pub forward: ForwardSection,
    pub ice: Vec<IceEntry>,
    pub log: LogSection,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            bind: "127.0.0.1:8787".into(),
            allowed_origins: Vec::new(),
            client_ip_header: String::new(),
            send_queue: 256,
            auth: AuthSection::default(),
            limits: LimitsSection::default(),
            forward: ForwardSection::default(),
            ice: Vec::new(),
            log: LogSection::default(),
        }
    }
}

fn hex_decode_32(s: &str) -> Option<[u8; 32]> {
    let b = s.as_bytes();
    if b.len() != 64 {
        return None;
    }
    let nib = |c: u8| match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        b'A'..=b'F' => Some(c - b'A' + 10),
        _ => None,
    };
    let mut out = [0u8; 32];
    for (i, o) in out.iter_mut().enumerate() {
        *o = (nib(b[2 * i])? << 4) | nib(b[2 * i + 1])?;
    }
    Some(out)
}

impl Settings {
    /// Parses a TOML document.
    ///
    /// # Errors
    /// On a syntax error or an unknown key (the message names the position, never a value).
    pub fn from_toml(text: &str) -> Result<Self, ConfigError> {
        toml::from_str(text).map_err(|e| ConfigError(format!("config file: {}", e.message())))
    }

    /// Checks the values and returns the socket address to bind.
    ///
    /// # Errors
    /// On an unparsable address, a bad token hash, an empty token list in token mode or a bad log level.
    pub fn validate(&self) -> Result<SocketAddr, ConfigError> {
        let Ok(addr) = self.bind.parse::<SocketAddr>() else {
            return err("bind must be an address like 0.0.0.0:8787");
        };
        if self.send_queue == 0 {
            return err("send_queue must be at least 1");
        }
        for h in &self.auth.token_sha256 {
            if hex_decode_32(h).is_none() {
                return err("auth.token_sha256 entries must be 64 hex characters");
            }
        }
        if self.auth.mode == AuthMode::Token && self.auth.token_sha256.is_empty() {
            return err("auth.mode is token but auth.token_sha256 is empty");
        }
        if !matches!(self.log.level.as_str(), "error" | "warn" | "info" | "debug") {
            return err("log.level must be error, warn, info or debug");
        }
        if self
            .client_ip_header
            .bytes()
            .any(|c| !(c.is_ascii_alphanumeric() || c == b'-'))
        {
            return err("client_ip_header must be a header name");
        }
        Ok(addr)
    }

    /// The relay-core configuration these settings describe.
    #[must_use]
    pub fn core_config(&self) -> CoreConfig {
        let mut c = CoreConfig::default();
        let l = &self.limits;
        macro_rules! set {
            ($($f:ident),*) => { $( if let Some(v) = l.$f { c.$f = v; } )* };
        }
        set!(
            signal_body,
            room_capacity,
            msg_rate,
            msg_burst,
            idle_ms,
            hello_timeout_ms,
            resume_ms,
            dedup_ms,
            queue_max_msgs,
            queue_max_age_ms,
            nameplate_ttl_ms,
            nameplate_closed_hold_ms,
            max_rooms,
            max_pairing_rooms,
            max_rooms_per_conn,
            max_pairing_rooms_per_conn,
            max_seats_per_ip,
            max_pairing_seats_per_ip,
            max_nameplates_per_conn,
            max_nameplates_per_ip,
            max_queued_total,
            max_sockets_per_ip,
            allocate_per_min,
            allocate_total_per_min,
            allocate_total_from_reserved,
            joins_per_min
        );
        c.ice = self
            .ice
            .iter()
            .map(|e| IceServer {
                urls: e.urls.clone(),
                username: e.username.clone(),
                credential: e.credential.clone(),
            })
            .collect();
        if self.forward.enabled {
            let mut f = ForwardConfig::default();
            if let Some(v) = self.forward.payload_max {
                f.payload_max = v;
            }
            if let Some(v) = self.forward.room_day_bytes {
                f.room_day_bytes = v;
            }
            if let Some(v) = self.forward.room_bytes_per_sec {
                f.room_bytes_per_sec = v;
            }
            if let Some(v) = self.forward.ip_day_bytes {
                f.ip_day_bytes = v;
            }
            c.forward = Some(f);
        }
        c
    }

    /// The auth hook for the configured mode. Call [`Settings::validate`] first.
    #[must_use]
    pub fn auth(&self) -> Box<dyn Auth> {
        match self.auth.mode {
            AuthMode::Public => Box::new(PublicAuth),
            AuthMode::Token => Box::new(TokenAuth::new(
                self.auth
                    .token_sha256
                    .iter()
                    .filter_map(|h| hex_decode_32(h))
                    .collect(),
            )),
        }
    }

    /// Whether a browser `Origin` header value may connect.
    #[must_use]
    pub fn origin_allowed(&self, origin: Option<&str>) -> bool {
        match origin {
            None => true,
            Some(_) if self.allowed_origins.is_empty() => true,
            Some(o) => self.allowed_origins.iter().any(|a| a == o),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_validate_and_match_core_defaults() {
        let s = Settings::default();
        assert!(s.validate().is_ok());
        assert_eq!(s.core_config().max_rooms, CoreConfig::default().max_rooms);
        assert!(s.core_config().forward.is_none());
    }

    #[test]
    fn toml_overrides_limits_and_forward() {
        let s = Settings::from_toml(
            "bind = \"0.0.0.0:9000\"\n[limits]\nmax_rooms = 5\n[forward]\nenabled = true\npayload_max = 1000\n[[ice]]\nurls = [\"stun:stun.example:3478\"]\n",
        )
        .unwrap();
        let c = s.core_config();
        assert_eq!(c.max_rooms, 5);
        assert_eq!(c.forward.unwrap().payload_max, 1000);
        assert_eq!(c.ice.len(), 1);
        assert_eq!(s.validate().unwrap().port(), 9000);
    }

    #[test]
    fn unknown_keys_and_bad_values_are_rejected() {
        assert!(Settings::from_toml("nope = 1").is_err());
        let s = Settings {
            bind: "not an address".into(),
            ..Settings::default()
        };
        assert!(s.validate().is_err());
        let mut s = Settings::default();
        s.auth.mode = AuthMode::Token;
        assert!(s.validate().is_err());
        s.auth.token_sha256 = vec!["zz".into()];
        assert!(s.validate().is_err());
    }

    #[test]
    fn error_text_never_contains_the_bad_hash() {
        let mut s = Settings::default();
        s.auth.token_sha256 = vec!["secret-value".into()];
        let e = s.validate().unwrap_err();
        assert!(!e.to_string().contains("secret-value"));
    }

    #[test]
    fn origin_rules() {
        let mut s = Settings::default();
        assert!(s.origin_allowed(Some("https://a")));
        s.allowed_origins = vec!["https://a".into()];
        assert!(s.origin_allowed(Some("https://a")));
        assert!(!s.origin_allowed(Some("https://b")));
        assert!(s.origin_allowed(None));
    }

    #[test]
    fn hex_hash_roundtrip() {
        let h = postapad_relay_core::hash_token("abc");
        let hex = h.iter().fold(String::new(), |mut a, b| {
            use std::fmt::Write;
            let _ = write!(a, "{b:02x}");
            a
        });
        assert_eq!(hex_decode_32(&hex), Some(h));
        assert_eq!(hex_decode_32("00"), None);
    }
}
