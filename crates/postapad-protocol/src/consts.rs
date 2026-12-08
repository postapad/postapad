//! Protocol constants: versions, hard size limits and the client timing rules.
//!
//! Every constant listed in [`CONSTANTS`] is also generated into the TypeScript package, so both
//! sides read the same numbers. Relay deployments may lower the advertised limits in `welcome`, never
//! raise them above the hard maximums here.

/// Protocol version spoken by this crate.
pub const PROTOCOL_V: u32 = 1;
/// Oldest protocol version this crate still accepts from a peer.
pub const MIN_PROTOCOL_V: u32 = 1;

/// Largest control (text) frame in bytes of UTF-8. A larger frame closes the connection.
pub const MAX_TEXT_FRAME: u32 = 32 * 1024;
/// Largest decoded `signal` body in bytes.
pub const SIGNAL_BODY_MAX: u32 = 16 * 1024;
/// Largest forwarder payload in bytes (after the 21-byte header).
pub const FORWARD_PAYLOAD_MAX: u32 = 64 * 1024;
/// Size of the forwarder frame header: type byte, room hash, peer id.
pub const FORWARD_HEADER_LEN: u32 = 21;
/// Type byte of a forwarder frame in protocol version 1.
pub const FORWARD_FRAME_TYPE: u32 = 0x01;

/// Maximum length of the `client` string in `hello`.
pub const CLIENT_NAME_MAX: u32 = 64;
/// Maximum length of an auth token.
pub const AUTH_TOKEN_MAX: u32 = 256;
/// Maximum number of ICE servers in `welcome`.
pub const ICE_SERVERS_MAX: u32 = 8;
/// Maximum number of URLs per ICE server.
pub const ICE_URLS_MAX: u32 = 4;
/// Maximum length of one ICE URL, user name or credential.
pub const ICE_FIELD_MAX: u32 = 256;

/// Relay: a repeated message id gets the stored reply again within this window.
pub const DEDUP_WINDOW_SEC: u32 = 120;
/// Relay: a seat is held this long after its socket is lost; a `join` with the resume token reclaims it.
pub const RESUME_WINDOW_SEC: u32 = 60;
/// Relay: signals to an away peer are queued up to this many messages ...
pub const QUEUE_MAX_MSGS: u32 = 32;
/// ... and for at most this long.
pub const QUEUE_MAX_AGE_SEC: u32 = 60;
/// Relay: a connection that sends no `hello` within this time is closed.
pub const HELLO_TIMEOUT_MS: u32 = 5_000;
/// Relay: a connection that sends nothing for this long is closed.
pub const IDLE_TIMEOUT_MS: u32 = 60_000;
/// Relay default: peers per room.
pub const DEFAULT_ROOM_CAPACITY: u32 = 2;
/// Relay default: lifetime of an allocated nameplate.
pub const DEFAULT_NAMEPLATE_TTL_SEC: u32 = 600;

/// Client: give up on opening the socket and receiving `welcome` after this long.
pub const CONNECT_TIMEOUT_MS: u32 = 10_000;
/// Client: give up waiting for the reply to a request after this long (then resend with the same id).
pub const REPLY_TIMEOUT_MS: u32 = 10_000;
/// Client: send `ping` this often while connected.
pub const PING_INTERVAL_MS: u32 = 20_000;
/// Client: first reconnect delay; doubles per attempt, with full jitter.
pub const BACKOFF_BASE_MS: u32 = 500;
/// Client: reconnect delay cap.
pub const BACKOFF_CAP_MS: u32 = 30_000;
/// Client: reconnect attempts when no transfer is active.
pub const RECONNECT_TRIES: u32 = 5;
/// Client: while a transfer is active, keep reconnecting for this long.
pub const ACTIVE_RECONNECT_MS: u32 = 600_000;

/// Every constant above, in order, for the TypeScript generator and the fixtures.
pub const CONSTANTS: &[(&str, u32)] = &[
    ("PROTOCOL_V", PROTOCOL_V),
    ("MIN_PROTOCOL_V", MIN_PROTOCOL_V),
    ("MAX_TEXT_FRAME", MAX_TEXT_FRAME),
    ("SIGNAL_BODY_MAX", SIGNAL_BODY_MAX),
    ("FORWARD_PAYLOAD_MAX", FORWARD_PAYLOAD_MAX),
    ("FORWARD_HEADER_LEN", FORWARD_HEADER_LEN),
    ("FORWARD_FRAME_TYPE", FORWARD_FRAME_TYPE),
    ("CLIENT_NAME_MAX", CLIENT_NAME_MAX),
    ("AUTH_TOKEN_MAX", AUTH_TOKEN_MAX),
    ("ICE_SERVERS_MAX", ICE_SERVERS_MAX),
    ("ICE_URLS_MAX", ICE_URLS_MAX),
    ("ICE_FIELD_MAX", ICE_FIELD_MAX),
    ("DEDUP_WINDOW_SEC", DEDUP_WINDOW_SEC),
    ("RESUME_WINDOW_SEC", RESUME_WINDOW_SEC),
    ("QUEUE_MAX_MSGS", QUEUE_MAX_MSGS),
    ("QUEUE_MAX_AGE_SEC", QUEUE_MAX_AGE_SEC),
    ("HELLO_TIMEOUT_MS", HELLO_TIMEOUT_MS),
    ("IDLE_TIMEOUT_MS", IDLE_TIMEOUT_MS),
    ("DEFAULT_ROOM_CAPACITY", DEFAULT_ROOM_CAPACITY),
    ("DEFAULT_NAMEPLATE_TTL_SEC", DEFAULT_NAMEPLATE_TTL_SEC),
    ("CONNECT_TIMEOUT_MS", CONNECT_TIMEOUT_MS),
    ("REPLY_TIMEOUT_MS", REPLY_TIMEOUT_MS),
    ("PING_INTERVAL_MS", PING_INTERVAL_MS),
    ("BACKOFF_BASE_MS", BACKOFF_BASE_MS),
    ("BACKOFF_CAP_MS", BACKOFF_CAP_MS),
    ("RECONNECT_TRIES", RECONNECT_TRIES),
    ("ACTIVE_RECONNECT_MS", ACTIVE_RECONNECT_MS),
];
