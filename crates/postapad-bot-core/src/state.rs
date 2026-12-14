//! The host's persistent state. It holds sealed envelopes and ids, never message text; the only plaintext
//! it can contain is the opt-in note-list cache (`docs/INBOX.md` section 14).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const STATE_VERSION: u32 = 1;

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct State {
    pub version: u32,
    /// The next `getUpdates` offset.
    pub offset: Option<i64>,
    /// Paired Telegram users by Telegram user id.
    pub users: BTreeMap<i64, User>,
    /// Per-user `seq` counters; kept when a user's last device goes so `seq` is never reused.
    pub seqs: BTreeMap<i64, u64>,
    pub devices: BTreeMap<String, Device>,
    pub pending: Vec<Pending>,
    /// `chat:message` of queued Telegram messages, with the time they were queued.
    pub dup: BTreeMap<String, Dup>,
    /// Random key of this host; pairing codes are derived from it and only their hashes are stored.
    pub secret: String,
    /// Envelope files to write and remove with the next batch (filled by state changes).
    #[serde(skip)]
    pub file_writes: Vec<(String, Vec<u8>)>,
    #[serde(skip)]
    pub file_deletes: Vec<String>,
    /// Times of wrong `/pair` codes per Telegram user.
    pub pair_fails: BTreeMap<i64, Vec<u64>>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct User {
    pub chat_id: i64,
    pub name: String,
    pub username: Option<String>,
    pub ask: String,
    pub last_note: Option<LastNote>,
    pub cache: Vec<CacheNote>,
    pub queue: Vec<Msg>,
    pub replies: Vec<ReplyEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LastNote {
    pub message: String,
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CacheNote {
    pub id: String,
    pub title: String,
    pub pinned: bool,
}

/// One queued message.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Msg {
    pub id: String,
    pub seq: u64,
    pub received_ms: u64,
    pub expires_ms: u64,
    /// Ids of the devices the envelope is sealed to.
    pub recipients: Vec<String>,
    /// The device that holds the claim.
    pub claim: Option<String>,
    pub choice: Option<Value>,
    /// The envelope bytes, standard base64. Kept in its own file, not in the index.
    #[serde(skip)]
    pub envelope: String,
    pub size: usize,
}

/// (chat, bot message) -> (message id, placed note).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplyEntry {
    pub chat: i64,
    pub bot_message: i64,
    pub message: String,
    pub note: Option<String>,
    pub created_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Device {
    pub id: String,
    pub user: i64,
    pub name: String,
    pub recipient: String,
    /// `SHA-256(token)`, lower-case hex.
    pub token_hash: String,
    pub paired_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PendingStatus {
    Pending,
    /// Dropped because 20 newer pairings were started.
    Dropped,
    TooManyDevices,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Pending {
    /// SHA-256 of the pairing code, lower-case hex (the code itself is derived on demand).
    pub code_hash: String,
    pub nonce: u32,
    pub token_hash: String,
    pub device_key: String,
    pub device_name: String,
    pub created_ms: u64,
    pub expires_ms: u64,
    pub status: PendingStatus,
}

/// A queued Telegram message: when, and the id it got (so a redelivery can be confirmed again).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Dup {
    pub ts: u64,
    pub id: String,
}
