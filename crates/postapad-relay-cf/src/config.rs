//! Operator configuration: a JSON document (Worker variable) and a list of token hashes (secret).

use postapad_protocol::message::IceServer;
use postapad_relay_core::{Auth, Config, ForwardConfig, PublicAuth, TokenAuth};
use serde::Deserialize;

/// Why a configuration was refused. The text never contains a token or a hash.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigError(pub String);

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ConfigError {}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ForwardJson {
    payload_max: Option<u32>,
    room_day_bytes: Option<u64>,
    room_bytes_per_sec: Option<u32>,
    ip_day_bytes: Option<u64>,
}

/// The settings document. Every field is optional; a missing one keeps the core's default
/// (the limits of `docs/PROTOCOL.md` section 9). Unknown fields are an error so a typo is noticed.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConfigJson {
    /// `"public"` (default) or `"token"`.
    auth: Option<String>,
    signal_body: Option<u32>,
    room_capacity: Option<u32>,
    msg_rate: Option<u32>,
    msg_burst: Option<u32>,
    idle_sec: Option<u64>,
    hello_timeout_ms: Option<u64>,
    resume_sec: Option<u64>,
    dedup_sec: Option<u64>,
    queue_max_msgs: Option<usize>,
    queue_max_age_sec: Option<u64>,
    nameplate_ttl_sec: Option<u64>,
    nameplate_closed_hold_sec: Option<u64>,
    max_rooms: Option<usize>,
    max_pairing_rooms: Option<usize>,
    max_rooms_per_conn: Option<usize>,
    max_pairing_rooms_per_conn: Option<usize>,
    max_seats_per_ip: Option<u32>,
    max_pairing_seats_per_ip: Option<u32>,
    max_nameplates_per_conn: Option<u32>,
    max_nameplates_per_ip: Option<u32>,
    max_queued_total: Option<usize>,
    max_sockets_per_ip: Option<u32>,
    allocate_per_min: Option<u32>,
    allocate_total_per_min: Option<u32>,
    allocate_total_from_reserved: Option<u32>,
    joins_per_min: Option<u32>,
    min_client_v: Option<u32>,
    ice: Option<Vec<IceServer>>,
    forward: Option<ForwardJson>,
}

/// Whether the settings ask for token auth.
fn wants_token(j: &ConfigJson) -> Result<bool, ConfigError> {
    match j.auth.as_deref() {
        None | Some("public") => Ok(false),
        Some("token") => Ok(true),
        Some(_) => Err(ConfigError("auth must be \"public\" or \"token\"".into())),
    }
}

fn secs(v: Option<u64>) -> Option<u64> {
    v.map(|s| s.saturating_mul(1000))
}

/// Parses the settings document (`""` or `"{}"` mean all defaults). Returns the core configuration
/// and whether token auth is required.
///
/// # Errors
/// Invalid JSON, an unknown field or an unknown auth mode.
pub fn parse_config(json: &str) -> Result<(Config, bool), ConfigError> {
    let text = if json.trim().is_empty() { "{}" } else { json };
    let j: ConfigJson = serde_json::from_str(text)
        .map_err(|e| ConfigError(format!("invalid relay settings: {e}")))?;
    let token = wants_token(&j)?;
    let mut c = Config::default();
    if let Some(v) = j.signal_body {
        c.signal_body = v;
    }
    if let Some(v) = j.room_capacity {
        c.room_capacity = v;
    }
    if let Some(v) = j.msg_rate {
        c.msg_rate = v;
    }
    if let Some(v) = j.msg_burst {
        c.msg_burst = v;
    }
    if let Some(v) = secs(j.idle_sec) {
        c.idle_ms = v;
    }
    if let Some(v) = j.hello_timeout_ms {
        c.hello_timeout_ms = v;
    }
    if let Some(v) = secs(j.resume_sec) {
        c.resume_ms = v;
    }
    if let Some(v) = secs(j.dedup_sec) {
        c.dedup_ms = v;
    }
    if let Some(v) = j.queue_max_msgs {
        c.queue_max_msgs = v;
    }
    if let Some(v) = secs(j.queue_max_age_sec) {
        c.queue_max_age_ms = v;
    }
    if let Some(v) = secs(j.nameplate_ttl_sec) {
        c.nameplate_ttl_ms = v;
    }
    if let Some(v) = secs(j.nameplate_closed_hold_sec) {
        c.nameplate_closed_hold_ms = v;
    }
    if let Some(v) = j.max_rooms {
        c.max_rooms = v;
    }
    if let Some(v) = j.max_pairing_rooms {
        c.max_pairing_rooms = v;
    }
    if let Some(v) = j.max_rooms_per_conn {
        c.max_rooms_per_conn = v;
    }
    if let Some(v) = j.max_pairing_rooms_per_conn {
        c.max_pairing_rooms_per_conn = v;
    }
    if let Some(v) = j.max_seats_per_ip {
        c.max_seats_per_ip = v;
    }
    if let Some(v) = j.max_pairing_seats_per_ip {
        c.max_pairing_seats_per_ip = v;
    }
    if let Some(v) = j.max_nameplates_per_conn {
        c.max_nameplates_per_conn = v;
    }
    if let Some(v) = j.max_nameplates_per_ip {
        c.max_nameplates_per_ip = v;
    }
    if let Some(v) = j.max_queued_total {
        c.max_queued_total = v;
    }
    if let Some(v) = j.max_sockets_per_ip {
        c.max_sockets_per_ip = v;
    }
    if let Some(v) = j.allocate_per_min {
        c.allocate_per_min = v;
    }
    if let Some(v) = j.allocate_total_per_min {
        c.allocate_total_per_min = v;
    }
    if let Some(v) = j.allocate_total_from_reserved {
        c.allocate_total_from_reserved = v;
    }
    if let Some(v) = j.joins_per_min {
        c.joins_per_min = v;
    }
    if let Some(v) = j.min_client_v {
        c.min_client_v = v;
    }
    if let Some(v) = j.ice {
        c.ice = v;
    }
    if let Some(f) = j.forward {
        let d = ForwardConfig::default();
        c.forward = Some(ForwardConfig {
            payload_max: f.payload_max.unwrap_or(d.payload_max),
            room_day_bytes: f.room_day_bytes.unwrap_or(d.room_day_bytes),
            room_bytes_per_sec: f.room_bytes_per_sec.unwrap_or(d.room_bytes_per_sec),
            ip_day_bytes: f.ip_day_bytes.unwrap_or(d.ip_day_bytes),
        });
    }
    Ok((c, token))
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn parse_hash(s: &str) -> Option<[u8; 32]> {
    let b = s.as_bytes();
    if b.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, pair) in b.chunks_exact(2).enumerate() {
        out[i] = (hex_nibble(pair[0])? << 4) | hex_nibble(*pair.get(1)?)?;
    }
    Some(out)
}

/// Builds the auth hook. `token_hashes` is a list of SHA-256 hashes in hex, separated by commas,
/// spaces or newlines. In token mode an empty list lets nobody in.
///
/// # Errors
/// An entry that is not 64 hex digits (the entry itself is not repeated in the message).
pub fn build_auth(token_mode: bool, token_hashes: &str) -> Result<Box<dyn Auth>, ConfigError> {
    if !token_mode {
        return Ok(Box::new(PublicAuth));
    }
    let mut hashes = Vec::new();
    for (n, item) in token_hashes
        .split(|c: char| c == ',' || c.is_whitespace())
        .filter(|s| !s.is_empty())
        .enumerate()
    {
        let h = parse_hash(item).ok_or_else(|| {
            ConfigError(format!("token hash number {} is not 64 hex digits", n + 1))
        })?;
        hashes.push(h);
    }
    Ok(Box::new(TokenAuth::new(hashes)))
}
