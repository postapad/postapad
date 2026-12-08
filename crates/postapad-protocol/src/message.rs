//! Control messages: JSON text frames with a `t` tag. Field order here is the canonical order on the
//! wire (the golden frames in `fixtures/protocol/` are byte-exact in it).
//!
//! Receivers ignore unknown fields (a newer peer may add optional ones within a protocol version);
//! an unknown `t` is a `bad-message`.

use std::fmt;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::ids::{
    AuthToken, Body, ClientName, MsgId, Nameplate, PeerId, ResumeToken, RoomId, SessionId,
};

/// A message from a client to the relay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "t", rename_all = "kebab-case")]
pub enum ClientMessage {
    /// First message on every connection.
    Hello(Hello),
    /// Reserve a nameplate for a short code.
    Allocate(Allocate),
    /// Take a seat in a room (or reclaim one with a resume token).
    Join(Join),
    /// Send an opaque payload to one peer or to all other peers of a room.
    Signal(ClientSignal),
    /// Release a nameplate early (the code has been used).
    CloseNameplate(CloseNameplate),
    /// Leave a room and free the seat.
    Leave(Leave),
    /// Keep-alive.
    Ping(Ping),
}

/// A message from the relay to a client.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "t", rename_all = "kebab-case")]
pub enum RelayMessage {
    /// Reply to `hello`.
    Welcome(Welcome),
    /// Reply to `allocate`.
    Allocated(Allocated),
    /// Reply to `join`.
    Joined(Joined),
    /// Reply to `signal`, `close-nameplate` and `leave`.
    Ack(Ack),
    /// A payload from another peer of a room.
    Signal(RelaySignal),
    /// Reply to `ping`.
    Pong(Pong),
    /// Another peer of a room changed state.
    Peer(PeerEvent),
    /// A request failed, or the connection is about to be closed.
    Error(RelayError),
}

/// Optional credentials in `hello`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Auth {
    /// Relay access token (auth mode `token`).
    pub token: AuthToken,
}

/// `hello`: protocol version, client name, optional credentials.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(optional_fields)]
pub struct Hello {
    /// Highest protocol version the client speaks.
    pub v: u32,
    /// Client name and version (no user information).
    pub client: ClientName,
    /// Credentials, when the relay requires them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<Auth>,
}

/// `allocate`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Allocate {
    /// Request id.
    pub id: MsgId,
}

/// `join`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(optional_fields)]
pub struct Join {
    /// Request id.
    pub id: MsgId,
    /// Room to join.
    pub room: RoomId,
    /// Token from an earlier `joined` of this room, to reclaim that seat and peer id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume: Option<ResumeToken>,
}

/// `signal` sent by a client.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(optional_fields)]
pub struct ClientSignal {
    /// Request id; receivers deduplicate by (`from`, `id`).
    pub id: MsgId,
    /// Room the sender has joined.
    pub room: RoomId,
    /// Recipient; absent means every other peer of the room.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<PeerId>,
    /// Opaque payload.
    pub body: Body,
}

/// `close-nameplate`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct CloseNameplate {
    /// Request id.
    pub id: MsgId,
    /// The `nameplate:` room whose nameplate is released.
    pub room: RoomId,
}

/// `leave`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Leave {
    /// Request id.
    pub id: MsgId,
    /// Room to leave.
    pub room: RoomId,
}

/// `ping`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Ping {
    /// Request id.
    pub id: MsgId,
}

/// Limits the relay enforces on this connection (each at most the protocol maximum).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct Limits {
    /// Largest decoded `signal` body in bytes.
    pub signal_body: u32,
    /// Largest forwarder payload in bytes (0 when the forwarder is off).
    pub forward_payload: u32,
    /// Peers per room.
    pub room_capacity: u32,
    /// Sustained messages per second per connection.
    pub msg_rate: u32,
    /// Message burst per connection.
    pub msg_burst: u32,
    /// A connection silent for this many seconds is closed.
    pub idle_sec: u32,
    /// A lost seat is held this many seconds for `join` with `resume`.
    pub resume_sec: u32,
}

/// One ICE server for WebRTC, as configured on the relay (clients have no built-in servers).
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(optional_fields)]
pub struct IceServer {
    /// `stun:`, `stuns:`, `turn:` or `turns:` URLs (1-4).
    pub urls: Vec<String>,
    /// TURN user name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    /// TURN credential.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential: Option<String>,
}

impl fmt::Debug for IceServer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("IceServer")
            .field("urls", &self.urls)
            .field("username", &self.username.as_ref().map(|_| "***"))
            .field("credential", &self.credential.as_ref().map(|_| "***"))
            .finish()
    }
}

/// `welcome`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct Welcome {
    /// Protocol version of this connection: the lower of the client's and the relay's.
    pub v: u32,
    /// Connection id.
    pub session: SessionId,
    /// Peer id of this connection (a resumed seat keeps its old one, see `joined.peer`).
    pub peer_id: PeerId,
    /// Enforced limits.
    pub limits: Limits,
    /// ICE servers for WebRTC; may be empty.
    pub ice: Vec<IceServer>,
    /// Whether the ciphertext forwarder (binary frames) is enabled.
    pub forward: bool,
    /// Oldest client protocol version the relay accepts.
    pub min_client_v: u32,
}

/// `allocated`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase")]
pub struct Allocated {
    /// Id of the `allocate` request.
    pub re: MsgId,
    /// The reserved nameplate; its room is `nameplate:<nameplate>`.
    pub nameplate: Nameplate,
    /// Seconds until the nameplate expires (relay clock).
    pub ttl_sec: u32,
}

/// `joined`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Joined {
    /// Id of the `join` request.
    pub re: MsgId,
    /// The room.
    pub room: RoomId,
    /// This connection's peer id in the room (the old one after a resume).
    pub peer: PeerId,
    /// Other peers in the room.
    pub peers: Vec<PeerId>,
    /// Fresh resume token for this seat; earlier tokens of the seat stop working.
    pub resume: ResumeToken,
}

/// `ack`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Ack {
    /// Id of the acknowledged request.
    pub re: MsgId,
}

/// `signal` delivered by the relay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct RelaySignal {
    /// The sender's message id.
    pub id: MsgId,
    /// The room.
    pub room: RoomId,
    /// Sender.
    pub from: PeerId,
    /// Opaque payload, unchanged.
    pub body: Body,
}

/// `pong`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Pong {
    /// Id of the `ping`.
    pub re: MsgId,
}

/// State of another peer in a room.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(rename_all = "kebab-case")]
pub enum PeerState {
    /// Took a new seat.
    Joined,
    /// Lost its connection; the seat is held for the resume window.
    Away,
    /// Reclaimed its seat; queued signals were delivered.
    Resumed,
    /// Left, or the resume window ran out; the seat is free.
    Left,
}

/// `peer`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct PeerEvent {
    /// The room.
    pub room: RoomId,
    /// The other peer.
    pub peer: PeerId,
    /// Its new state.
    pub state: PeerState,
}

/// Error codes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(rename_all = "kebab-case")]
pub enum ErrorCode {
    /// The client's protocol version is below `minClientV` (fatal).
    BadVersion,
    /// The relay needs a token and `hello` had none (fatal).
    AuthRequired,
    /// The token was wrong (fatal).
    AuthFailed,
    /// Too many messages, connections, allocations or joins; retry after `retryAfterMs`.
    RateLimited,
    /// A body, payload or frame is over the limit.
    TooLarge,
    /// The room has no free seat.
    RoomFull,
    /// The room does not exist, or this connection has not joined it.
    UnknownRoom,
    /// The recipient is not in the room.
    UnknownPeer,
    /// The nameplate expired or was closed.
    NameplateExpired,
    /// A binary frame arrived but the forwarder is off.
    ForwardDisabled,
    /// The room's forwarder quota is used up.
    QuotaExceeded,
    /// The frame is not a valid message (bad JSON, unknown `t`, invalid field, or no `hello` first).
    BadMessage,
    /// Relay fault; retry later.
    Internal,
}

impl ErrorCode {
    /// The wire name.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::BadVersion => "bad-version",
            Self::AuthRequired => "auth-required",
            Self::AuthFailed => "auth-failed",
            Self::RateLimited => "rate-limited",
            Self::TooLarge => "too-large",
            Self::RoomFull => "room-full",
            Self::UnknownRoom => "unknown-room",
            Self::UnknownPeer => "unknown-peer",
            Self::NameplateExpired => "nameplate-expired",
            Self::ForwardDisabled => "forward-disabled",
            Self::QuotaExceeded => "quota-exceeded",
            Self::BadMessage => "bad-message",
            Self::Internal => "internal",
        }
    }

    /// After a fatal error the relay closes the connection; the client must not reconnect with the
    /// same settings.
    #[must_use]
    pub fn is_fatal(self) -> bool {
        matches!(
            self,
            Self::BadVersion | Self::AuthRequired | Self::AuthFailed
        )
    }
}

/// `error`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename_all = "camelCase", optional_fields)]
pub struct RelayError {
    /// Id of the failed request, when the error answers one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub re: Option<MsgId>,
    /// What went wrong.
    pub code: ErrorCode,
    /// For `rate-limited`: milliseconds to wait before retrying.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u32>,
}

impl ClientMessage {
    /// The request id; `hello` has none.
    #[must_use]
    pub fn id(&self) -> Option<&MsgId> {
        match self {
            Self::Hello(_) => None,
            Self::Allocate(m) => Some(&m.id),
            Self::Join(m) => Some(&m.id),
            Self::Signal(m) => Some(&m.id),
            Self::CloseNameplate(m) => Some(&m.id),
            Self::Leave(m) => Some(&m.id),
            Self::Ping(m) => Some(&m.id),
        }
    }
}

/// The `t` tags, in declaration order (for the fixtures' vocabulary check).
pub const CLIENT_TAGS: &[&str] = &[
    "hello",
    "allocate",
    "join",
    "signal",
    "close-nameplate",
    "leave",
    "ping",
];
/// The relay `t` tags, in declaration order.
pub const RELAY_TAGS: &[&str] = &[
    "welcome",
    "allocated",
    "joined",
    "ack",
    "signal",
    "pong",
    "peer",
    "error",
];
/// Every error code, in declaration order.
pub const ERROR_CODES: &[ErrorCode] = &[
    ErrorCode::BadVersion,
    ErrorCode::AuthRequired,
    ErrorCode::AuthFailed,
    ErrorCode::RateLimited,
    ErrorCode::TooLarge,
    ErrorCode::RoomFull,
    ErrorCode::UnknownRoom,
    ErrorCode::UnknownPeer,
    ErrorCode::NameplateExpired,
    ErrorCode::ForwardDisabled,
    ErrorCode::QuotaExceeded,
    ErrorCode::BadMessage,
    ErrorCode::Internal,
];
/// Every peer state, in declaration order.
pub const PEER_STATES: &[PeerState] = &[
    PeerState::Joined,
    PeerState::Away,
    PeerState::Resumed,
    PeerState::Left,
];
