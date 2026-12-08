// Generated from the Rust crate postapad-protocol. Do not edit: run `npm run protocol:gen`.

/**
 * Message id: a ULID in canonical form (26 upper-case Crockford base32 characters, first one
 * `0`..`7`). Every client request carries one; replies echo it as `re`.
 */
export type MsgId = string;

/**
 * Resume token: 16 random bytes, base64url without padding (22 characters). A bearer secret.
 */
export type ResumeToken = string;

/**
 * Relay-assigned connection id: 1-64 characters of `[A-Za-z0-9_-]`. Opaque to clients.
 */
export type SessionId = string;

/**
 * Nameplate: the public half of a short code, a decimal number 1-9999 without leading zeros.
 */
export type Nameplate = string;

/**
 * Room id: `nameplate:<nameplate>` (pairing by short code) or `pair:<43 base64url characters>`
 * (paired devices; 32 bytes, canonical encoding).
 */
export type RoomId = string;

/**
 * Free-form client name and version, for example `postapad-web/1.2.3`: 1-64 printable ASCII
 * characters. Must not identify the user.
 */
export type ClientName = string;

/**
 * Relay access token (auth mode `token`): 1-256 visible ASCII characters. A secret: it is sent
 * only inside `hello`, never in a URL.
 */
export type AuthToken = string;

/**
 * Opaque `signal` payload: standard base64 with padding, canonical, 1-16384 decoded bytes.
 * The relay never interprets it.
 */
export type Body = string;

/**
 * Relay-assigned peer id, unique within a relay instance while the seat lives. Also the 4-byte
 * peer field of a forwarder frame (big-endian).
 */
export type PeerId = number;

/**
 * A message from a client to the relay.
 */
export type ClientMessage = { "t": "hello" } & Hello | { "t": "allocate" } & Allocate | { "t": "join" } & Join | { "t": "signal" } & ClientSignal | { "t": "close-nameplate" } & CloseNameplate | { "t": "leave" } & Leave | { "t": "ping" } & Ping;

/**
 * A message from the relay to a client.
 */
export type RelayMessage = { "t": "welcome" } & Welcome | { "t": "allocated" } & Allocated | { "t": "joined" } & Joined | { "t": "ack" } & Ack | { "t": "signal" } & RelaySignal | { "t": "pong" } & Pong | { "t": "peer" } & PeerEvent | { "t": "error" } & RelayError;

/**
 * Optional credentials in `hello`.
 */
export type Auth = { 
/**
 * Relay access token (auth mode `token`).
 */
token: AuthToken, };

/**
 * `hello`: protocol version, client name, optional credentials.
 */
export type Hello = { 
/**
 * Highest protocol version the client speaks.
 */
v: number, 
/**
 * Client name and version (no user information).
 */
client: ClientName, 
/**
 * Credentials, when the relay requires them.
 */
auth?: Auth, };

/**
 * `allocate`.
 */
export type Allocate = { 
/**
 * Request id.
 */
id: MsgId, };

/**
 * `join`.
 */
export type Join = { 
/**
 * Request id.
 */
id: MsgId, 
/**
 * Room to join.
 */
room: RoomId, 
/**
 * Token from an earlier `joined` of this room, to reclaim that seat and peer id.
 */
resume?: ResumeToken, };

/**
 * `signal` sent by a client.
 */
export type ClientSignal = { 
/**
 * Request id; receivers deduplicate by (`from`, `id`).
 */
id: MsgId, 
/**
 * Room the sender has joined.
 */
room: RoomId, 
/**
 * Recipient; absent means every other peer of the room.
 */
to?: PeerId, 
/**
 * Opaque payload.
 */
body: Body, };

/**
 * `close-nameplate`.
 */
export type CloseNameplate = { 
/**
 * Request id.
 */
id: MsgId, 
/**
 * The `nameplate:` room whose nameplate is released.
 */
room: RoomId, };

/**
 * `leave`.
 */
export type Leave = { 
/**
 * Request id.
 */
id: MsgId, 
/**
 * Room to leave.
 */
room: RoomId, };

/**
 * `ping`.
 */
export type Ping = { 
/**
 * Request id.
 */
id: MsgId, };

/**
 * Limits the relay enforces on this connection (each at most the protocol maximum).
 */
export type Limits = { 
/**
 * Largest decoded `signal` body in bytes.
 */
signalBody: number, 
/**
 * Largest forwarder payload in bytes (0 when the forwarder is off).
 */
forwardPayload: number, 
/**
 * Peers per room.
 */
roomCapacity: number, 
/**
 * Sustained messages per second per connection.
 */
msgRate: number, 
/**
 * Message burst per connection.
 */
msgBurst: number, 
/**
 * A connection silent for this many seconds is closed.
 */
idleSec: number, 
/**
 * A lost seat is held this many seconds for `join` with `resume`.
 */
resumeSec: number, };

/**
 * One ICE server for WebRTC, as configured on the relay (clients have no built-in servers).
 */
export type IceServer = { 
/**
 * `stun:`, `stuns:`, `turn:` or `turns:` URLs (1-4).
 */
urls: Array<string>, 
/**
 * TURN user name.
 */
username?: string, 
/**
 * TURN credential.
 */
credential?: string, };

/**
 * `welcome`.
 */
export type Welcome = { 
/**
 * Protocol version of this connection: the lower of the client's and the relay's.
 */
v: number, 
/**
 * Connection id.
 */
session: SessionId, 
/**
 * Peer id of this connection (a resumed seat keeps its old one, see `joined.peer`).
 */
peerId: PeerId, 
/**
 * Enforced limits.
 */
limits: Limits, 
/**
 * ICE servers for WebRTC; may be empty.
 */
ice: Array<IceServer>, 
/**
 * Whether the ciphertext forwarder (binary frames) is enabled.
 */
forward: boolean, 
/**
 * Oldest client protocol version the relay accepts.
 */
minClientV: number, };

/**
 * `allocated`.
 */
export type Allocated = { 
/**
 * Id of the `allocate` request.
 */
re: MsgId, 
/**
 * The reserved nameplate; its room is `nameplate:<nameplate>`.
 */
nameplate: Nameplate, 
/**
 * Seconds until the nameplate expires (relay clock).
 */
ttlSec: number, };

/**
 * `joined`.
 */
export type Joined = { 
/**
 * Id of the `join` request.
 */
re: MsgId, 
/**
 * The room.
 */
room: RoomId, 
/**
 * This connection's peer id in the room (the old one after a resume).
 */
peer: PeerId, 
/**
 * Other peers in the room.
 */
peers: Array<PeerId>, 
/**
 * Fresh resume token for this seat; earlier tokens of the seat stop working.
 */
resume: ResumeToken, };

/**
 * `ack`.
 */
export type Ack = { 
/**
 * Id of the acknowledged request.
 */
re: MsgId, };

/**
 * `signal` delivered by the relay.
 */
export type RelaySignal = { 
/**
 * The sender's message id.
 */
id: MsgId, 
/**
 * The room.
 */
room: RoomId, 
/**
 * Sender.
 */
from: PeerId, 
/**
 * Opaque payload, unchanged.
 */
body: Body, };

/**
 * `pong`.
 */
export type Pong = { 
/**
 * Id of the `ping`.
 */
re: MsgId, };

/**
 * State of another peer in a room.
 */
export type PeerState = "joined" | "away" | "resumed" | "left";

/**
 * `peer`.
 */
export type PeerEvent = { 
/**
 * The room.
 */
room: RoomId, 
/**
 * The other peer.
 */
peer: PeerId, 
/**
 * Its new state.
 */
state: PeerState, };

/**
 * Error codes.
 */
export type ErrorCode = "bad-version" | "auth-required" | "auth-failed" | "rate-limited" | "too-large" | "room-full" | "unknown-room" | "unknown-peer" | "nameplate-expired" | "forward-disabled" | "quota-exceeded" | "bad-message" | "internal";

/**
 * `error`.
 */
export type RelayError = { 
/**
 * Id of the failed request, when the error answers one.
 */
re?: MsgId, 
/**
 * What went wrong.
 */
code: ErrorCode, 
/**
 * For `rate-limited`: milliseconds to wait before retrying.
 */
retryAfterMs?: number, };
