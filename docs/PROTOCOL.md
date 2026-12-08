# Postapad relay protocol

Version 1. This document is the contract between Postapad clients (web, desktop, command line) and a Postapad relay. The relay helps two devices find each other and exchange connection setup messages; it never sees note content, because everything the devices exchange through it is encrypted end to end before it is sent.

Sources of truth:

| What | Where |
| --- | --- |
| Message types, limits, constants | Rust crate `crates/postapad-protocol` |
| TypeScript types and constants | `packages/protocol/src/gen/`, generated from the crate (`npm run protocol:gen`); a cargo test fails when they are stale |
| Golden frames | `fixtures/protocol/` (see `fixtures/README.md`), run by both the Rust and the TypeScript tests |

A change to the protocol changes the crate, regenerates the TypeScript, updates the golden frames and this document in the same change.

## 1. Model

- A client opens one WebSocket to a relay. Relay URLs are configuration chosen by the user; no client has a built-in relay.
- **Rooms** connect peers. A room holds at most `limits.roomCapacity` peers (default 2).
  - `nameplate:<n>`: a pairing room. A client asks the relay to `allocate` a nameplate `n` (1-9999), shows the short code `n-DDDDDD` to the user, and both devices join `nameplate:<n>`. The six digits never reach the relay; the devices use them as the password of a key exchange that runs inside `signal` bodies, so the relay learns only the public nameplate and one wrong guess ends the attempt.
  - `pair:<key>`: the room of two already paired devices. `<key>` is 32 bytes in base64url without padding, derived by both devices from their shared pair key and the current UTC day, so the room name changes daily and the relay cannot link it across days.
- **Signals** are opaque base64 payloads (at most 16 KiB decoded) that the relay passes from one peer to another. They carry the key exchange and, once encrypted, the WebRTC connection setup.
- The optional **forwarder** passes binary frames between the peers of a room when a direct connection is impossible. It is off unless the relay operator enables it; its payloads are ciphertext.
- The relay keeps only short-lived, bounded state in memory (rooms, nameplates, queued signals, reply cache). Its clock is the only clock used for time limits; clients never compare clocks with each other.

## 2. Framing

- **Control frames** are WebSocket text frames holding one JSON object with a `t` (type) field. A frame is at most 32 KiB of UTF-8 (`MAX_TEXT_FRAME`); a larger frame gets `error too-large` and the relay closes the connection.
- **Forwarder frames** are WebSocket binary frames (section 6).
- Field names are camelCase, `t` values and enum values kebab-case.
- **Canonical encoding** (what senders write and what the golden frames pin byte for byte): compact JSON, no whitespace, `t` first, then the fields in the order of the tables below, optional fields omitted when absent, strings as UTF-8 without escaping beyond what JSON requires.
- **Receivers** accept any valid JSON object: any key order, whitespace, unknown fields (ignored, so a peer may add optional fields within a protocol version) and `null` for an optional field (treated as absent). An unknown `t`, a missing or mistyped required field, or a value that breaks the rules of section 3 is `bad-message`. Senders never write duplicate keys; a receiver may reject a frame that has them.
- Integers are unsigned 32-bit (`0` to `4294967295`); booleans are JSON booleans.

## 3. Scalar types

| Type | Wire form | Notes |
| --- | --- | --- |
| `MsgId` | ULID: 26 characters of upper-case Crockford base32, first one `0`-`7` | Unique per sender; time-ordered. Lower case is not accepted, so equal ids are equal strings. |
| `PeerId` | integer | Assigned by the relay; also the 4-byte peer field of a forwarder frame. |
| `SessionId` | 1-64 characters of `A-Z a-z 0-9 - _` | Assigned by the relay per connection. |
| `Nameplate` | decimal string `1`-`9999`, no leading zero | |
| `RoomId` | `nameplate:<Nameplate>` or `pair:<43 base64url characters>` | The `pair:` part must decode to exactly 32 bytes in canonical form. Other prefixes are `bad-message`. |
| `ResumeToken` | 22 base64url characters (16 bytes), canonical | A bearer secret. |
| `ClientName` | 1-64 printable ASCII characters | Product and version, for example `postapad-web/1.2.3`. Never user information. |
| `AuthToken` | 1-256 visible ASCII characters | A secret. |
| `Body` | standard base64 with padding, canonical, 1-16384 decoded bytes | Opaque. Over 16384 bytes is `too-large`. |

"Canonical" base64 means the text is exactly what encoding the decoded bytes gives back: correct padding (or none, for base64url) and zero bits in the unused part of the last character.

## 4. Messages

### 4.1 Client to relay

| `t` | Fields (canonical order) | Reply |
| --- | --- | --- |
| `hello` | `v`, `client`, `auth?: {token}` | `welcome`, or `error` and close |
| `allocate` | `id` | `allocated` |
| `join` | `id`, `room`, `resume?` | `joined` |
| `signal` | `id`, `room`, `to?`, `body` | `ack`; the recipients get `signal` |
| `close-nameplate` | `id`, `room` | `ack` |
| `leave` | `id`, `room` | `ack` |
| `ping` | `id` | `pong` |

- `hello` must be the first frame; anything else first is `bad-message` and the connection is closed. A relay closes a connection that sends no `hello` within 5 s. `v` is the highest protocol version the client speaks (at least 1).
- `join` creates a `pair:` room on first use. A `nameplate:` room exists only while its nameplate is allocated (`unknown-room` otherwise, `nameplate-expired` once it ran out or was closed). A full room is `room-full`.
- `signal` without `to` goes to every other peer of the room. `to` naming a peer that is not in the room is `unknown-peer`. The sender must have joined the room (`unknown-room` otherwise).
- `close-nameplate` releases the nameplate of a `nameplate:` room (the code has been used); the peers inside stay connected until they leave.

### 4.2 Relay to client

| `t` | Fields (canonical order) |
| --- | --- |
| `welcome` | `v`, `session`, `peerId`, `limits`, `ice`, `forward`, `minClientV` |
| `allocated` | `re`, `nameplate`, `ttlSec` |
| `joined` | `re`, `room`, `peer`, `peers`, `resume` |
| `ack` | `re` |
| `signal` | `id`, `room`, `from`, `body` |
| `pong` | `re` |
| `peer` | `room`, `peer`, `state` |
| `error` | `re?`, `code`, `retryAfterMs?` |

- `re` is the `id` of the request a reply answers.
- `welcome.limits` = `{signalBody, forwardPayload, roomCapacity, msgRate, msgBurst, idleSec, resumeSec}`: the limits the relay enforces on this connection. `signalBody` is 1-16384, `forwardPayload` 0-65536 (0 exactly when `forward` is false), `roomCapacity` at least 2, the rest non-zero.
- `welcome.ice` lists at most 8 ICE servers `{urls, username?, credential?}` with 1-4 `stun:`, `stuns:`, `turn:` or `turns:` URLs each (every string at most 256 bytes). Clients use only these servers for WebRTC; there is no built-in default. The list may be empty.
- `joined.peer` is this connection's peer id in the room: the `welcome.peerId`, or the old peer id when a seat was resumed. `joined.peers` lists the other peers.
- `signal` from the relay carries the sender's `id` unchanged, and `from`.
- `peer.state` is `joined` (took a new seat), `away` (lost its connection; the seat is held), `resumed` (reclaimed the seat) or `left` (left, or the hold ran out; the seat is free).
- `allocated.ttlSec` is the remaining nameplate lifetime in seconds of the relay clock (default 600).

### 4.3 Errors

| Code | Meaning | Fatal |
| --- | --- | --- |
| `bad-version` | Client version below `minClientV` | yes |
| `auth-required` | The relay needs a token and `hello` had none | yes |
| `auth-failed` | The token was wrong | yes |
| `rate-limited` | Over a rate limit; wait `retryAfterMs` milliseconds | |
| `too-large` | A frame, body or payload is over its limit | |
| `room-full` | No free seat | |
| `unknown-room` | The room does not exist, or this connection has not joined it | |
| `unknown-peer` | The recipient is not in the room | |
| `nameplate-expired` | The nameplate ran out or was closed | |
| `forward-disabled` | A binary frame arrived but the forwarder is off | |
| `quota-exceeded` | The room's forwarder quota is used up | |
| `bad-message` | Not a valid message (section 2) | before `hello`: yes |
| `internal` | Relay fault; retry later | |

After a fatal error the relay closes the connection with WebSocket close code 1008. A client does not reconnect automatically after a fatal error; it reports it (for example "this relay needs a token").

Error reasons inside implementations are fixed texts. Neither side ever echoes a frame, a field value, a token or a body into an error or a log.

## 5. Versions

- `hello.v` is the client's highest version. The relay answers with `welcome.v = min(hello.v, relay version)` and `welcome.minClientV`, the oldest client version it accepts. If `hello.v` is below `minClientV`, the relay sends `error bad-version` and closes.
- Both sides then speak `welcome.v`. A client that cannot speak that version closes the connection.
- Within a version, changes are additive only: new optional fields, which older receivers ignore. Anything else (a new message, a new required field, a new error code, a new room kind, a changed meaning) is a new version.
- The end-to-end session between two devices (section 8) has its own version, bound into its handshake.

## 6. Forwarder frames

Only when `welcome.forward` is true. Binary frame layout:

| Offset | Size | Content |
| --- | --- | --- |
| 0 | 1 | Type `0x01` |
| 1 | 16 | Room hash: the first 16 bytes of SHA-256 over the UTF-8 room id |
| 17 | 4 | Peer id, big-endian: the recipient when a client sends, the sender when the relay delivers |
| 21 | 1-65536 | Payload (ciphertext) |

- The sender must have joined the room; the recipient must be in it (`unknown-room`, `unknown-peer`).
- A shorter frame, another type byte, or a payload over `limits.forwardPayload` is rejected (`bad-message`, `too-large`). A binary frame while the forwarder is off is `forward-disabled`.
- The relay replaces the peer field with the sender's peer id and delivers the frame unchanged otherwise. Forwarder frames have no ids and no acknowledgements: reliability is the job of the session layer above (section 8).
- Per-room byte quotas apply (`quota-exceeded`).

## 7. Reliability: ids, idempotency and resume

Mobile links drop, stall and reconnect. The protocol makes every request safe to repeat.

- **Ids.** Every request except `hello` has a fresh `id` (ULID). A client that gets no reply within 10 s, or reconnects before getting one, sends the same request again with the **same** `id`.
- **Relay deduplication.** The relay remembers the reply to each `(peer, id)` (the connection before a join) for 120 s and answers a repeated id with the same reply instead of acting again. A repeated `signal` is therefore delivered once.
- **Receiver deduplication.** Receivers drop a `signal` whose `(from, id)` they have already seen.
- **Resume.** `joined.resume` is a fresh random token for the seat; earlier tokens of that seat stop working. When a connection is lost, the relay holds the seat for `limits.resumeSec` (default 60 s) and tells the other peers `peer away`. A client that reconnects in time sends `hello`, then `join` with the same room and `resume`, and gets its old peer id back (`joined.peer`); the others see `peer resumed`. After the hold, the seat is freed and the others see `peer left`. A wrong or expired token is treated like a `join` without one.
- **Queued signals.** Signals to an `away` peer are queued (at most 32 messages, at most 60 s) and delivered after it resumes. Older queued signals are dropped first when the queue is full; the session layer resends what it needs.
- **Client timing** (constants in the generated `constants.ts`): connect and `welcome` within 10 s; reply within 10 s; `ping` every 20 s (the relay closes a connection that is silent for `limits.idleSec`, default 60 s); reconnect after `500 ms × 2^n` with full jitter, capped at 30 s; up to 5 attempts, or for up to 10 minutes while a transfer is active.

## 8. Transport layers

The relay protocol is the lowest building block. Postapad's device-to-device sessions are layered so that new link types and new uses add to the stack rather than replace it:

| Layer | Role | Examples |
| --- | --- | --- |
| L3 channels | Named message streams, each ordered and acknowledged | `transfer` (sharing notes) |
| L2 resume | Session id, outbox with acknowledgement and retransmission, message-id deduplication, switching links without losing messages | |
| L1 secure | End-to-end authenticated encryption between two device keys; the protocol version is bound into the handshake | |
| L0 links | Unreliable byte pipes | WebRTC data channel, relay forwarder (section 6), in-memory (tests), direct WebSocket |

- The relay only ever carries L1 output: key exchange messages (public by design) and encrypted frames. WebRTC connection setup (SDP, ICE candidates) travels inside encrypted `signal` bodies, so the relay cannot redirect a connection; the encryption of the data channel itself is not relied on.
- The TypeScript interfaces of the layers are in `packages/protocol/src/transport.ts`. The L1-L3 formats and rules are in [SESSION.md](SESSION.md), versioned on their own.

## 9. Authentication and limits

- Auth modes, chosen by the relay operator: `public` (no token; rate limits only) and `token` (the relay stores SHA-256 hashes of allowed tokens; the client sends its token in `hello.auth.token`). Tokens are never put in the URL or query string, and never logged.
- Default limits of the reference relay (all configurable): 8 concurrent connections per IP; 20 messages per second per connection with a burst of 60; 10 `allocate` per IP per minute, and 120 over all addresses together once 5,000 of the 9,999 nameplate numbers are reserved (settings `allocate_total_per_min` and `allocate_total_from_reserved`, on Cloudflare `allocateTotalPerMin` and `allocateTotalFromReserved`; 0 applies the limit always). Below the mark only the per-IP limit counts, so a few addresses cannot block pairing for everyone. Above it, many addresses together cannot fill the table: a number stays reserved for at most twice the nameplate lifetime, so at 120 per minute the table stays below about 7,500 numbers with the defaults; 30 joins per IP per minute; room and nameplate idle lifetime 10 minutes; signal body 16 KiB; forwarder 64 MiB per room per day at 1 MiB/s and 256 MiB per IP per day; 10,000 session rooms and 2,000 pairing rooms per relay. Over a limit the relay answers `error rate-limited` with `retryAfterMs` (the forwarder's daily budgets answer `quota-exceeded`).
- Caps against one client using up the relay (IPv6 addresses are counted by their /56 network; the address itself is never stored): 32 rooms per connection, of which 2 pairing rooms; 128 seats per IP, of which 16 pairing seats; 4 open nameplates per connection and 8 per IP; 4,096 signals waiting for absent peers in the whole relay (a sender that would exceed it gets `rate-limited` and resends later). A used nameplate number is reserved for 60 seconds after `close-nameplate` (instead of its whole lifetime), and a pairing room that empties ends its nameplate, so an abandoned code does not count against its owner for 10 minutes. Clients treat these like any other `rate-limited` answer: the pairing dialog says the relay is busy, and a code that turns out to be occupied (`room-full` right after `allocate`) is replaced by a new one up to three times.

## 10. Privacy rules

- The relay never sees note content, passwords, short-code digits or keys: `Body` and forwarder payloads are opaque to it and it never decodes their meaning.
- Implementations print secrets (`AuthToken`, `ResumeToken`, `Body`, ICE credentials) as `***` in debug output, and errors never contain frame content.
- `ClientName` identifies software, not people.

## 11. Example

```
client  {"t":"hello","v":1,"client":"postapad-web/0.118.0"}
relay   {"t":"welcome","v":1,"session":"s_4f9Kx2-a","peerId":7,"limits":{"signalBody":16384,"forwardPayload":0,"roomCapacity":2,"msgRate":20,"msgBurst":60,"idleSec":60,"resumeSec":60},"ice":[],"forward":false,"minClientV":1}
client  {"t":"allocate","id":"01JEX4Q8M2Z7T3V5W9Y0A1B2C3"}
relay   {"t":"allocated","re":"01JEX4Q8M2Z7T3V5W9Y0A1B2C3","nameplate":"42","ttlSec":600}
client  {"t":"join","id":"01JEX4Q8M3AB7CDEFGHJKMNPQR","room":"nameplate:42"}
relay   {"t":"joined","re":"01JEX4Q8M3AB7CDEFGHJKMNPQR","room":"nameplate:42","peer":7,"peers":[],"resume":"ZGVmZ2hpamtsbW5vcHFycw"}
        ... the other device joins with the code 42-DDDDDD ...
relay   {"t":"peer","room":"nameplate:42","peer":9,"state":"joined"}
client  {"t":"signal","id":"01JEX4Q8M5ZZZZZZZZZZZZZZZZ","room":"nameplate:42","body":"c3Bha2UyLW1zZy0x"}
relay   {"t":"ack","re":"01JEX4Q8M5ZZZZZZZZZZZZZZZZ"}
```
