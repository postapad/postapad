# Postapad device sessions

Version 1. How two Postapad devices keep one conversation going across links that drop, duplicate, reorder and change: the layers L1 (secure), L2 (resume) and L3 (channels) of the transport stack in [PROTOCOL.md](PROTOCOL.md) section 8. The handshakes and frame encryption of L1 are in [CRYPTO.md](CRYPTO.md).

Sources of truth:

| What | Where |
| --- | --- |
| TypeScript implementation | `packages/protocol/src/session/` (`wire.ts` format, `core.ts` state machine, `secure.ts` L1, `session.ts` runtime, `memory.ts` test link) |
| Rust implementation | `crates/postapad-protocol/src/session/` (`wire.rs` format, `core.rs` state machine, `secure.rs` L1 as a sans-IO state machine; the `crypto` feature plugs in `postapad-crypto`) |
| Fixtures | `fixtures/session/` (see `fixtures/README.md`): `wire.json` (format) and `scenarios.json` (state machine scripts) |

Both implementations run the same fixtures. A change to this document changes the fixtures and every implementation in the same change.

## 1. Links (L0)

A link is an unreliable pipe of byte frames: frames may be lost, repeated or reordered, and the link may close at any time. Every link carries frames of up to 16,384 bytes (the relay's signal body limit), and a link never delivers bytes that were sent on another link. Kinds: WebRTC data channel, relay forwarder, relay signals, direct WebSocket, in-memory (tests).

## 2. Secure link (L1)

One Noise handshake per link, then encrypted frames (CRYPTO.md sections 4-6). A new link always runs a new handshake.

### 2.1 Envelope

Every link frame is one envelope:

| First byte | Rest |
| --- | --- |
| `0x01` handshake | step (1 byte: the message's position in the handshake, 0-based, counting both directions), then the Noise message |
| `0x02` frame | one encrypted frame (CRYPTO.md section 6) |

Anything else, an envelope of one byte, or one over 16,384 bytes is ignored.

### 2.2 Handshake on a lossy link

- Roles are fixed per session: between paired devices the initiator is the device with the byte-wise lower Noise public key; in pairing it is the device that typed the code.
- A side expects only the next step; other steps are ignored. A message that fails is fatal for this link (`handshake-failed`).
- A side that waits for the peer sends its last message again every 1 s. A side that receives a repeat of a peer message it already read (byte for byte equal) answers with its own following message again; a changed repeat is ignored.
- The side that **read** the last handshake message is open at once. The side that **wrote** it is open only when the first frame from the peer opens: until then the peer has not proven its part (in pairing, the pre-shared key enters only with the last message). Until open it keeps resending its last message.
- Frames that arrive before a side has its keys are kept (at most 16) and opened once the keys exist.
- A handshake not open after 15 s fails (`handshake-timeout`) and closes the link.

### 2.3 Frames

Each frame carries one L2 frame of at most 16,359 bytes (16,384 - 1 envelope byte - 24 bytes of counter and tag). Frames that do not open (replayed, older than the replay window, damaged, wrong key or direction) are dropped silently; the replay window belongs to CRYPTO.md section 6.

## 3. Session frames (L2)

The plaintext of one encrypted frame is one session frame. Integers are unsigned big-endian. `chan` is a channel name: 1 length byte, then 1-32 ASCII characters matching `[a-z][a-z0-9-]*`.

| Type | Layout after the type byte |
| --- | --- |
| `0x01` hello | version (1 byte, `1`), flags (1 byte: bit 0 = `seen`, other bits zero), session id (16 bytes), ack count (1 byte, 0-255), ack entries |
| `0x02` data | `chan`, seq (4 bytes), id length (1 byte, 0-64), id (ASCII `[A-Za-z0-9._:-]`), payload (the rest, possibly empty) |
| `0x03` ack | ack count (1 byte, 1-255), ack entries |
| `0x04` close | code (1 byte): `0` normal, `1` other version, `2` restarted |
| `0x05` ping | nothing |
| `0x06` pong | nothing |

**Ack entry**: `chan`, `next` (4 bytes), map (8 bytes). Every seq below `next` was delivered; bit *i* of the 64-bit map (bit 0 = least significant) means seq `next + 1 + i` is held, waiting for a gap to fill. A seq above 2³² - 1 is invalid. Channel names in one list are unique.

**Data id**: length 0 means the automatic id `#<seq>` (decimal); otherwise the given id. Given ids cannot start with `#`.

**Limits**: a session frame is at most 16,359 bytes, so a message (data payload) is at most 16,256 bytes (16,359 minus the largest data header, 103 bytes). Senders use seqs 0 to 2³² - 2.

**Decoding** checks the total size first (`too-large`), then reads fields in order; the first failing rule gives the error:

| Error | When |
| --- | --- |
| `bad-frame` | Too short for the next field, bytes left over, a reserved flag bit set |
| `unknown-type` | Type byte not in the table |
| `bad-channel` | Channel name length 0 or over 32, or a character outside the rule |
| `bad-id` | Id length over 64 or a character outside the rule |
| `bad-ack` | No entries in `ack`, a repeated channel (checked after the entry is read), a map bit past 2³² - 1 |
| `too-large` | Frame over 16,359 bytes |

The encoding is canonical: decoding a valid frame and encoding it again gives the same bytes. Receivers drop frames that do not decode; the session goes on.

## 4. Session state machine (L2 resume, L3 channels)

The state machine has no clock and no I/O: it takes events with the current time (ms) and returns actions in order. `scenarios.json` pins its exact behaviour.

### 4.1 Events and actions

Events: `open(channel)`, `send(channel, id?, payload)`, `linkUp`, `linkDown`, `receive(frame bytes)`, `tick`, `close`.
Actions: `tx(frame)` (send on the current link), `deliver(channel, id, payload)`, `acked(channel, id)` (the peer delivered it), `state(connecting | open | reconnecting)`, `closed(reason)`, `linkDead`.

Channels are kept in the order they were first opened or sent on; every loop over channels uses that order, and within a channel ascending seq order.

### 4.2 Configuration

| Name | Default | Meaning |
| --- | --- | --- |
| `window` | 64 (1-64) | Messages per channel in flight beyond the peer's `next` |
| `rtoBaseMs`, `rtoMaxMs` | 1000, 16000 | Resend timeout after *n* tries: `min(rtoMaxMs, rtoBaseMs × 2ⁿ)` |
| `pingMs` | 10000 | Send `ping` when nothing was sent for this long |
| `deadMs` | 30000 | The link is dead when nothing was received for this long |

### 4.3 Rules

- **Session id**: 16 random bytes per side per session. The session survives link changes, not restarts: a peer `hello` with a session id other than the first one seen means the peer restarted → send `close` code 2, close with `peer-restarted`. Resuming work after a restart (for example a transfer) belongs to the channel's user (resumable transfers: [TRANSFER.md](TRANSFER.md)).
- **Link up**: if open, state `reconnecting`; then send `hello` (`seen` false, ack entries of every channel that has received data). Until the peer's `hello` arrives on this link, `hello` is resent at `rto(tries)` and every received frame other than `hello` and `close` is dropped.
- **Peer hello**: other version → send `close` code 1, close with `bad-version`. Otherwise apply its ack entries; if its `seen` is false, answer `hello` with `seen` true; on the first `hello` of this link, state `open` and send every message in the window not known held by the peer (also those already sent on an earlier link), resetting their tries; otherwise send window messages never sent yet.
- **Channels**: a session keeps at most 255 channels, because a `hello` carries at most 255 ack entries. Opening or sending on a 256th channel fails with `too-many-channels` and changes nothing.
- **Send**: a given id that is pending returns `pending`; one acknowledged earlier (the last 65,536 per channel are remembered) returns `done`; nothing is sent again. Otherwise the message gets the next seq and is sent at once if the session is open and the seq is below the peer's `next` + `window`, else later.
- **Data**: for a channel never opened: dropped, no ack. Seq below `next`: answer with an ack (a repeat). Seq above `next + 64`, or 2³² - 1: dropped. Seq equal to `next`: deliver it and every held seq that follows, then ack. Otherwise hold it (once) and ack. Each ack carries the channel's entry.
- **Ack** (and the entries of `hello`): an entry for an unknown channel or with `next` above what was sent is ignored. Messages below `next` are acknowledged (`acked`, in seq order) and leave the outbox; messages in the map are not resent. Then the window may admit unsent messages.
- **Tick**: if nothing was received for `deadMs` → `linkDead`, link down (state `reconnecting` if it was open). Before the peer's `hello`: resend `hello` when due. Otherwise resend each in-window message not known held whose `sentAt + rto(tries)` has passed (tries + 1), then `ping` if nothing was sent for `pingMs`. `ping` is answered with `pong`.
- **Deadline**: the earliest of `lastReceived + deadMs`, the next `hello` resend (before the peer's `hello`), else every resend time and `lastSent + pingMs`; none without a link.
- **Close**: local close sends `close` code 0 if a link is up and closes with `closed`; a received `close` (any time a link is up) closes with `peer-closed`. After closing every event does nothing and `send` fails.

### 4.4 Runtime

The runtime attaches links: each gets its own L1 handshake, and the newest one that opens becomes current (the previous one is closed) and gets `linkUp`. A link whose peer key differs from the first one's is refused. Timers only call `tick` at the deadline; they never order work. Channel `send` returns a promise that resolves on `acked` and rejects when the session closes; messages delivered while nobody listens are kept for the first listener.

### 4.5 Sessions between paired devices (web app)

`apps/web/src/share/session/` runs sessions between two paired devices. It is not part of the fixtures; another implementation that wants to talk to it follows these rules.

- **Room**: both devices join the daily pair room of their two keys (PROTOCOL.md) on every enabled relay they may use; during the first two hours of a UTC day they also keep yesterday's room. A session is bound to one relay peer: frames from another peer id in the room start nothing until that session ends.
- **Relay-signal link**: the first link of every session is made of relay signals. Each frame is `0x53`, a u32 generation (big-endian), then the L1 frame. The Noise initiator picks a new random generation for every relay-signal link it opens; the responder follows the newest generation it sees and ignores retired ones, so frames from an old session never reach a new one. Frames longer than 8,192 bytes are not sent on this link (the relay body is text), so bulk data waits for one of the links below.
- **Nudge**: a responder that has something to send asks the initiator to open a session with `0x4E` and 8 random bytes, every 3 seconds until a session opens. The initiator answers each nudge value once.
- **Link channel** (`link`, inside the session): one byte type. `1` starts a WebRTC attempt (its offer, answer and candidates then travel as `link` messages, never as plain relay signals); `2` asks to move to the relay forwarder; `3` declines that; `4` says "I have data, find a link"; `5` says no path was found. After 15 seconds without a direct link, each side asks its user once per session whether to continue through the relay forwarder; both must agree, otherwise the session ends with `no-path`.
- **Transfers** run on the `transfer` channel (TRANSFER.md). The endpoint closes with the session; a send that did not finish is sent again with the same bytes on the next session, and the receiver resumes from what it stored without asking its user again.
