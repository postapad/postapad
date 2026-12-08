# Postapad transfers

Version 1. How one device sends a byte string (today: a share bundle, a zip with a manifest) to a paired device over a session channel, and how that survives dropped links and reloads. The session layers are in [SESSION.md](SESSION.md); this is the `transfer` channel on top of them.

Sources of truth:

| What | Where |
| --- | --- |
| Wire format, geometry, ranges | `packages/protocol/src/transfer/wire.ts` |
| Endpoint (sender and receiver rules) | `packages/protocol/src/transfer/endpoint.ts` |
| Store interface, in-memory store | `packages/protocol/src/transfer/store.ts` |
| IndexedDB store | `apps/web/src/share/transfer-store.ts` |
| Fixtures | `fixtures/transfer/` (see `fixtures/README.md`): `wire.json` (format, geometry, ranges, ids) and `scenarios.json` (receiver scripts) |

A second implementation (for example Rust) runs the same fixtures. A change to this document changes the fixtures and every implementation in the same change.

## 1. Idea

- The channel is named `transfer`. A session delivers each message once and in order per channel while it lives, but it ends with `peer-restarted` when either device restarts (SESSION.md section 4.3). A transfer that must outlive that is resumed here: the receiver keeps what it has on disk, and the sender offers the **same bytes** again on the new session.
- Nothing is split by the session layer, so the sender cuts the content into **chunks** that each fit one channel message (at most 16,256 bytes).
- The content is identified by its SHA-256. The receiver hands the bytes on (to import) only after it computed the SHA-256 of the assembled bytes and found it equal to the offered one.
- Authenticity comes from the session (the peer is a paired device). The hash protects against loss, corruption and damaged storage.

## 2. Messages

Integers are unsigned big-endian. The plaintext of each channel message is one transfer message: a type byte, the transfer id, then the fields. A message is at most 16,256 bytes. Receivers drop messages that do not decode; the transfer goes on.

**Transfer id** (`tid`, 16 bytes): the first 16 bytes of the SHA-256 of the content. The same content always has the same id, which is what makes resuming possible without the sender storing anything.

| Type | Direction | Layout after the transfer id |
| --- | --- | --- |
| `0x01` offer | sender to receiver | size (8 bytes, at most 2⁴⁸ - 1), chunk size (4 bytes), SHA-256 (32 bytes), name length (2 bytes, 0-255), name (UTF-8) |
| `0x02` accept | receiver to sender | ranges: the chunks the receiver already holds |
| `0x03` chunk | sender to receiver | index (4 bytes), data (the rest) |
| `0x04` have | receiver to sender | ranges: progress report |
| `0x05` done | receiver to sender | status (1 byte): `0` verified, `1` hash mismatch |
| `0x06` cancel | either way | reason (1 byte): `0` declined, `1` canceled, `2` bad offer, `3` failed |

**Ranges**: count (2 bytes, at most 1,024), then per range start (4 bytes) and end (4 bytes), half-open (`end` excluded). Ranges are ascending, not empty, and neither overlap nor touch: the encoding of a set of chunk indexes is unique. A holder of more than 1,024 ranges reports only the lowest ones.

**Name**: a label for the user (file name). Strict UTF-8 (no overlong forms, no surrogates), no NUL, at most 255 bytes. It is never used as a path.

**Geometry**: `size` 1 to 2⁴⁸ - 1; `chunk size` 1 to 16,235 (16,256 minus the 21-byte chunk header); the chunk count `ceil(size / chunk size)` at most 2³² - 1. Chunk *i* has `chunk size` data bytes, except the last one, which has the rest. Senders use 16,000 unless told otherwise.

**Decoding** checks the total size first (`too-large`), then reads fields in order; the first failing rule gives the error:

| Error | When |
| --- | --- |
| `too-large` | Message over 16,256 bytes |
| `unknown-type` | Type byte not 1-6 |
| `bad-message` | Too short for the next field, bytes left over, status or reason out of range, a chunk without data or with index 2³² - 1 |
| `bad-ranges` | Count over 1,024, an empty or backwards range, ranges unsorted, overlapping or touching |
| `bad-name` | Name length over 255, invalid UTF-8, NUL |
| `bad-offer` | Size field above 2⁴⁸ - 1, or geometry outside the limits (checked after the name) |

The encoding is canonical: decoding a valid message and encoding it again gives the same bytes.

## 3. Sender

1. Compute the SHA-256 of the content; the transfer id is its first 16 bytes. Send `offer`.
2. On `accept` with ranges *R*: send `chunk` for every index not in *R*, in ascending order, with at most 16 (configurable) chunk messages unacknowledged by the session. Chunk messages carry the message id `<tid hex>:<index>.<pass>` where `pass` counts the `accept` messages answered for this transfer (so a second pass is not dropped as an already acknowledged id). A newer `accept` replaces a running pass.
3. On `done` verified: finished. On `done` hash mismatch: the send failed (`hash-mismatch`); sending the same bytes again starts over because the receiver dropped everything.
4. On `cancel`: the send failed with `declined` (reason 0), `canceled`, `rejected` (2) or `failed`.
5. `have` is a progress report only. Delivery inside a session is reliable, so a sender never resends because of it.
6. A closed session fails every running send with `session-closed`. To resume, the app sends the same bytes again on a new session; it needs the bytes (the share dialog builds the bundle again; the same selection gives the same bytes only when nothing changed, otherwise it is a new transfer).
7. The sender's user can cancel: send `cancel` reason 1 and stop.

## 4. Receiver

On `offer` (tid, size, chunk size, SHA-256, name), in this order:

1. The same transfer is already running in this session: answer `accept` with the chunks held (a repeat).
2. `size` above the receiver's limit (default 512 MiB): `cancel` reason 2.
3. A stored record of this id exists. It matches when the peer, size, chunk size and SHA-256 are equal to the offer's. If it does not match, delete it and go on as for a new offer. If it matches and is **verified**: answer `done` verified and hand the bytes on again (the import is idempotent). If it matches and is **receiving**: resume without asking the user, answer `accept` with the held chunks (stored chunk indexes).
4. The transfer id is not the first 16 bytes of the offered SHA-256: `cancel` reason 2.
5. Ask the user. No: `cancel` reason 0. Yes: store a record (state receiving) and answer `accept` with no ranges.

On `chunk` for a running transfer: drop it when the index is out of range, the data length is not the chunk's length, or the chunk is already held. Otherwise store it durably, then count it as held. After every 64 new chunks (configurable) send `have`. When all chunks are held:

1. Assemble the bytes in chunk order and compute their SHA-256.
2. Equal to the offered one: mark the record **verified**, send `done` verified, hand the bytes on (to import). The record and chunks stay until the importer calls release.
3. Not equal: delete the record and chunks, send `done` hash mismatch, report the failure.

A storage failure sends `cancel` reason 3 and drops the running transfer (the stored partial stays for a later resume). `cancel` from the sender deletes the partial. The receiver's user can cancel too: delete the partial and send `cancel` reason 1.

Nothing leaves the receiver before step 1 and 2 above: the importer never sees bytes whose hash was not checked.

## 5. Storage

The receiver persists, per transfer, a record and the chunks, so that a reload loses nothing that was acknowledged by `have`/`accept`.

| Field | Meaning |
| --- | --- |
| `tid` | Transfer id, 32 lower-case hex characters |
| `peer` | Fingerprint of the sending device; a partial is only resumed with the same device |
| `name`, `size`, `chunkSize` | From the offer |
| `sha256` | 64 lower-case hex characters |
| `state` | `receiving` or `verified` |
| `createdAt` | Milliseconds since the epoch |

Chunks are stored per index and are written before they count as held. A store call resolves only after the data is durable.

Web: IndexedDB database `postapad-transfers`, version 1, with object store `records` (key path `tid`) and `chunks` (key `[tid, index]`, value the chunk bytes). Cancelling (by the user) deletes the partial; nothing deletes it implicitly, except a hash mismatch or a changed offer.

## 6. Resume after a reload

1. Both devices restart their sessions (SESSION.md: a restart ends the old one with `peer-restarted`).
2. The sender (its user, or the app when the same bundle is still at hand) sends the same bytes again: same transfer id, same chunk size.
3. The receiver finds its stored record (rule 3 above), answers `accept` with the held chunks and is not asked again.
4. The sender sends only the missing chunks. The receiver verifies and hands on as usual.

A receiver that reloaded in the middle of a chunk may hold fewer chunks than the sender believes: that is why only `accept` counts.

## 7. Fixtures

`fixtures/transfer/wire.json`: `good` messages (decoded form and exact bytes in lower-case hex; `zeros: n` appends n zero bytes to the bytes and to `data`), `bad` byte strings with the decode error, `geometry` (validity, chunk count and lengths), `ranges` (indexes to canonical ranges), `missing` (chunks to send for a held set), `ids` (SHA-256 and transfer id of known bytes).

`fixtures/transfer/scenarios.json`: scripts for the receiver. Each case lists an optional stored state, the user's answer, and steps (a message from the sender and the exact messages the receiver answers with); then how often the user was asked, how often verified bytes were handed on and what the store holds. The content is the three bytes `abc` in chunks of 2.
