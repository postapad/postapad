# Postapad sidecar protocol

Status: version 1 (`sidecarApi = 1`), as built. Draft until the first desktop release: it may still change, but every change lands here, in the fixtures and in both implementations together.
Audience: implementers of the Rust sidecar (`crates/postapad-vault`, `crates/postapad-sidecar`, `postapad sidecar`), the TypeScript client (`packages/sidecar-client`) and the Electron main process.

The desktop app keeps notes in a **folder vault**: a real folder of `.md` files ([STORAGE.md](STORAGE.md) section 7). A Rust process, the **sidecar**, owns that folder. Electron main spawns it and talks to it over stdin/stdout. The renderer (the same web build as the PWA) sees a normal `StorageBackend` (`docs/STORAGE.md`) whose calls travel as frames through main to the sidecar. The renderer never sees a file system path: it names notes by id, groups and attachments by vault-relative names, and main picks and remembers the vault folder (section 12, [DESKTOP.md](DESKTOP.md)).

Sources of truth, in order:

1. [STORAGE.md](STORAGE.md) for what every storage operation means, and its section 7 for the folder vault on disk. This document never changes those semantics; it only says how calls travel.
2. This document for framing, methods, errors, limits and lifecycle.
3. `fixtures/sidecar/` for golden frames and scripted sessions (section 13). The Rust and TypeScript implementations both run against them in CI; a protocol change updates this document, the fixtures and both implementations in one change.
4. Where this document is silent about a storage detail (check order, event order inside one call), the in-memory reference backend in `packages/core/src/storage/` decides, and the conformance suite pins it.

Contents: 1 Processes · 2 Launch · 3 Framing · 4 Frames · 5 Handshake and connections · 6 Ordering · 7 Methods · 8 Errors · 9 Cancellation, progress, liveness and limits · 10 Crash and restart · 11 Folder vault (moved to STORAGE.md) · 12 Path confinement · 13 Fixtures and conformance · 14 Versioning · 15 Types

## 1. Processes

```
renderer (web build)              Electron main (host)                   sidecar (postapad sidecar)
SidecarBackend  ── request ──►   validates, adds conn  ── stdin NDJSON ──►  reader thread
  (StorageBackend)                                                          │ one writer thread per vault
                 ◄── frames ──   routes by conn       ◄── stdout NDJSON ──  stdout writer (single)
                                 stderr → main log    ◄── stderr (redacted log lines)
```

- **Host**: the process that spawns the sidecar and owns its stdio. In the app this is Electron main; in tests it is a Node test transport. The host is the only party that may call host methods (names starting with `$`).
- **Connection** (`conn`): one logical client of the vault, usually one app window. The host assigns connection numbers; a renderer never chooses one. Connection `0` is the host itself.
- **One sidecar per open vault.** A second sidecar on the same folder is refused by a lock (STORAGE.md section 7.7).
- The sidecar opens no network sockets and reads no environment for configuration other than what section 2 lists.

## 2. Launch

```
postapad sidecar --vault <absolute dir> [--create] [--cache-dir <absolute dir>] [--no-watch] [--log <error|warn|info|debug>]
```

| Argument | Meaning |
| --- | --- |
| `--vault` | Absolute path of the vault folder. The sidecar canonicalizes it once at start and confines every later path to it (section 12). A relative path is a usage error. |
| `--create` | Create the folder (one level, parent must exist) when it is missing. Without it a missing folder exits with code 3. |
| `--cache-dir` | Absolute folder for the scan index (STORAGE.md section 7.1). Electron main passes a folder under the app's per-user data. Default: the per-user cache folder of the platform. A relative path is a usage error. |
| `--no-watch` | No OS watcher and no polling: external changes are seen only at open. The `status` frame then says `watcher: "off"`. For tests and diagnostics; the app never passes it. |
| `--log` | stderr verbosity, default `info`. |

- stdin: request frames. stdout: sidecar frames only (nothing else is ever printed to stdout). stderr: log lines (section 2.2).
- The sidecar's working directory is irrelevant (the host sets it to the app's resource folder); it never resolves a relative path against it.
- Environment: none read except `RUST_BACKTRACE` (honoured by the runtime) and, only when `--cache-dir` is missing, the variables that locate the per-user cache folder (`LOCALAPPDATA`; `HOME`; `XDG_CACHE_HOME`). No env var can change the vault, the limits or the lock.

### 2.1 Exit codes

| Code | Meaning | Host reaction |
| --- | --- | --- |
| 0 | stdin reached end of file; everything flushed | normal |
| 1 | stdin or stdout failed (a broken pipe) | treated as a crash |
| 2 | usage error | bug: show error, do not restart |
| 3 | vault cannot be opened (missing without `--create`, not a folder, no permission to list it) | show "vault not available", do not restart |
| 4 | vault is locked by another sidecar | show "vault open elsewhere", do not restart |
| 101 or abnormal termination | panic or crash | restart with backoff (section 10) |

A panic anywhere ends the process with code 101: a panic hook logs `panic` (without the panic text, which could hold content) and exits. The writer thread never catches a panic and continues, because its in-memory cache may then disagree with the disk. The disk is the truth; a fresh process rebuilds the cache from it.

### 2.2 stderr log

One JSON object per line: `{"at":<epoch ms>,"level":"info","msg":"...","fields":{...}}`. Never logged, at any level: note text, revision text, vault file text, attachment bytes, note titles, file or folder names below the vault root, the absolute vault path, search queries. Values of these kinds are wrapped in a `Redacted<T>` type whose `Debug` and `Display` print `***`. Allowed: note ids, counts, sizes, durations, method names, error codes, OS error kinds (not their messages when they embed paths).

## 3. Framing

- **NDJSON**: each frame is one JSON value (an object) encoded as UTF-8 and terminated by one `\n` (0x0A). No `\r`, no BOM, no blank lines (a reader skips a line that is empty after removing a trailing `\r`, for robustness). JSON escapes every control character in strings, so a frame never contains a raw newline.
- **Maximum frame size**: 64 MiB (67 108 864 bytes) including the `\n`, in both directions. The limit is reported in `$hello` (`limits.maxFrameBytes`).
- **Oversize input**: the sidecar's reader stops buffering at the limit, discards bytes up to the next `\n`, and answers with error `too-large` (id recovered as below). The process continues.
- **Unparseable input**: error `bad-frame`. The process continues.
- **Id recovery**: every request frame must start with the exact bytes `{"id":` followed by the decimal id and `,` (the TypeScript client builds frames with `id` as the first key, which `JSON.stringify` preserves). When a frame cannot be parsed, the sidecar reads the id from this prefix if present and answers with that `id` and `conn: null`; otherwise with `id: null`. The host matches an error with `conn: null` to the oldest in-flight request with that id (ids are unique per host, section 5).
- **Strings**: JSON strings must be well-formed Unicode. A lone surrogate escape (`"\ud800"`) makes the frame unparseable (`bad-frame`). Clients therefore check text with `String.prototype.isWellFormed()` before sending and reject locally with `invalid-input`, which is what STORAGE.md requires for such text.
- **Numbers**: ids, sizes and times are integers within ±(2^53 − 1). Times are epoch milliseconds.
- **Bytes**: attachment bytes are a standard base64 string (RFC 4648 §4, with padding, no line breaks) in a field named `bytes`.
- **Unknown fields**: rejected (`bad-params` for params, `bad-frame` for the envelope). Compatibility comes from the `sidecarApi` handshake, not from ignoring fields. Inside an `evt` frame's `event`, unknown fields are ignored by both readers.
- **Outgoing frames over the limit**: a `res` frame that would exceed `maxFrameBytes` is replaced by an error `res` with code `too-large` for the same `id` and `conn` (the client splits `readMany` and retries, section 7.1); an `evt` frame that would exceed it is replaced by a `reset` event of the same `cause`; other frames are small by construction.

## 4. Frames

### 4.1 Host to sidecar: request

```json
{"id":17,"conn":1,"method":"write","params":{"id":"01JFD3Q8ZK7W2N5V9XGMRT4B6C","text":"---\n...","expectedRev":"5f0c..."}}
```

| Field | Rule |
| --- | --- |
| `id` | Integer 1 … 2^53 − 1. The host makes ids unique among its own in-flight requests (main renumbers renderer ids, see [DESKTOP.md](DESKTOP.md)). |
| `conn` | Integer 0 … 2^31 − 1. Must be an open connection (section 5) or 0. |
| `method` | A name from section 7. `$` methods only with `conn: 0`. |
| `params` | Object; `{}` when the method has none. A missing `params` is read as `{}` (the TypeScript encoder always writes it). |

### 4.2 Sidecar to host

Every sidecar frame has a string tag `t`.

| `t` | Shape | Meaning |
| --- | --- | --- |
| `res` | `{"t":"res","id":17,"conn":1,"ok":true,"result":...}` | Success of request `id`. |
| `res` | `{"t":"res","id":17,"conn":1,"ok":false,"error":{"code":"conflict","message":"...","currentRev":"..."}}` | Failure (section 8). `conn` is `null` only for a line that could not be read (`bad-frame`, `too-large`); `id` is then the recovered id or `null`. |
| `evt` | `{"t":"evt","cause":1,"event":{"kind":"note","change":"updated","id":"...","rev":"..."}}` | A storage event, sent **once** for all connections. `cause` is the connection whose request caused it, or `0` for anything else (watcher, host method). The `event` object is a STORAGE.md event **without** `origin`; each client sets `origin = (cause === myConn) ? "local" : "external"`. |
| `progress` | `{"t":"progress","id":40,"conn":1,"handled":200,"total":1000}` | Progress of a long request (section 9). |
| `opening` | `{"t":"opening","done":300,"total":1500}` | Progress of the vault open (section 5.3). Only before the first `$hello` answer; no `id`/`conn`. |
| `status` | `{"t":"status","vault":"ok","watcher":"ok"}` | Vault-level state change (section 9.3). Sent once to everyone. |

Every sidecar frame kind, with real examples, is in `fixtures/sidecar/golden/` (section 13.1). The host adds frames of its own on a window's channel, never on stdout: `{"t":"link","state":"up"|"down"|"dead","epoch":n}` (section 10) and the error `res` frames it answers itself (`busy`, a duplicate request id as `bad-frame`, `outcome-unknown` and `sidecar-exited`; section 8).

The host forwards `evt` and `status` frames to every connection's window and `res`/`progress` frames to the window of `conn`, keeping stdout order per window.

Extra event kind beyond STORAGE.md (never passed to `StorageBackend` listeners; the client exposes it separately):

| `kind` | Fields | Meaning |
| --- | --- | --- |
| `foreign` | `change: "changed"` | The set or content of foreign files (STORAGE.md section 7.4) changed; re-run `listForeign` if shown. |

## 5. Handshake and connections

### 5.1 `$hello` (host, `conn: 0`, must be the first request)

Params: `{"client":"postapad-desktop/0.1.0","accept":{"min":1,"max":1}}`.
Before `$hello` succeeds every other request fails with `not-ready`. The sidecar answers after the vault is open and scanned (the scan builds the summary cache; budget below 2 s for 10 000 notes on an SSD, not a contract).

Result:

```json
{
  "sidecarApi": 1,
  "version": "0.1.0",
  "vault": {"id": "01JFD...", "name": "Postapad", "readOnly": false},
  "capabilities": {"kind": "folder", "persistent": true, "folders": true, "fileNames": true, "blobs": true,
                   "externalChanges": true, "vaultFiles": true, "revisions": true,
                   "textSearch": false, "foreignFiles": true, "revisionAuthors": true,
                   "revisionBeforeAi": true},
  "limits": {"maxFrameBytes": 67108864, "maxNoteBytes": 16777216, "maxBlobBytes": 33554432,
             "maxBatchItems": 1000, "maxReadMany": 1000, "maxInFlightPerConn": 256}
}
```

- `sidecarApi` is the protocol version (section 14); `version` is the version of the `postapad-sidecar` crate that answered, for logs and the About dialog only (never compared).
- `vault.id` is the ULID in `.postapad/vault.json` (STORAGE.md section 7.2); `vault.name` is the folder's own name (never a path). `readOnly` is true when the folder is not writable or a newer app made it; every mutation then fails with `read-only`.
- `capabilities` holds every `StorageCapabilities` flag plus protocol-only flags (`textSearch`, `foreignFiles`, `revisionAuthors`, `revisionBeforeAi`, `ledger`, `ledgerRead`). A flag that is false or missing makes the related methods fail with `unsupported`. As built, a folder vault reports every flag `true` except `textSearch` (no candidate index yet; `searchCandidates` answers `{"ids":null}`).
- `limits` are the values of section 9.4. The client reads them from here, never from its own defaults, once the handshake is done.
- Right after a successful `$hello` the sidecar writes one `status` frame (section 9.3) and queues a quiet full rescan, so a change made between the open and the handshake is reported.
- The `params` are checked (`client` a string, `accept` exactly `{min, max}` with integers) even though only `accept` is used; `client` is not logged.
- If `sidecarApi` is outside `accept`, the sidecar still answers; the **host** decides: it closes stdin and reports "the app and its storage engine do not match" (no data is touched).
- A second `$hello` fails with `bad-params`.

### 5.3 Opening progress

Frames on the wire: `{"t":"opening","done":300,"total":1500}` (counted) and `{"t":"opening","done":0,"total":0}` (liveness only).

The vault is opened (lock, recovery, scan) before the sidecar reads its first request, so a large first scan is silent for as long as it lasts. The sidecar therefore writes typed `opening` frames on stdout while it opens: `done` of `total` files are accounted for (the total comes from the stat pass; files reused from the scan index count as done at once; a frame goes out about every 100 ms or 1 %). The last frame has `done == total`. Counted frames are sent only when at least 64 files have to be read, so a small or already indexed vault shows no progress bar. A read phase with fewer files still sends count-less liveness frames, at most one per second, so the host timer keeps running (the host does not show them). Liveness frames are independent of that: every phase whose cost grows with the vault (index load, trash pass, stat walk) also sends `{"t":"opening","done":0,"total":0}` at most once per second while it runs, so a slow volume keeps the host's timer alive even when nothing has to be read. A frame with `total` 0 carries no count: the host re-arms its timer and neither forwards nor shows it, and a fast open sends none. The sidecar sends nothing while a single file-system call blocks, so one call stalled for longer than the host's quiet period still times out. `opening` frames never follow the `$hello` answer. The alternative, answering `$hello` first and opening afterwards, was rejected: it would put a not-ready state into every method.

Host rules: the first `$hello` must arrive within 60 s of the spawn or of the last `opening` frame (counted or not), whichever is later, so a vault that keeps making progress never times out and a sidecar that goes quiet is given up on after 60 s (the start fails and the app offers Retry / Choose another folder / Quit). Nothing depends on stderr text. The host forwards the progress to the windows ([DESKTOP.md](DESKTOP.md) section 6, `vault.onOpening`) and ignores late output of a process it already gave up on.

### 5.2 `$open` / `$close` (host)

- `$open {"conn": n}`: creates connection `n` (1 … 2^31 − 1, never reused within one sidecar process). A number used before, open or closed: `already-exists`. `0` or out of range: `bad-params`.
- `$close {"conn": n}`: closes it. Requests of `n` already queued still run to completion (a mutation is never abandoned half way); their responses are still written and the host drops them. Later requests on `n` fail with `unavailable` (message "the connection is not open"). Closing a connection that is not open: `not-found`.
- A request on a connection that was never opened fails with `unavailable` the same way. Connection `0` (the host) may call every method, storage methods included.
- Events are not per connection, so opening and closing has no effect on event delivery other than who receives them in the host.

In tests, a conformance `peer()` is a second connection on the same sidecar; `reopen()` is a new sidecar process on the same folder.

## 6. Ordering

STORAGE.md requires that a local mutation's events are delivered before its promise resolves, in mutation order. Correctness never relies on timers; order comes from one queue and one output stream.

1. **One writer thread per vault** executes, in arrival order, every request that reads or changes vault state: all `StorageBackend` methods (reads included, so a read always sees every earlier write), `listForeign`, `readForeign`, `adoptForeign`, `$locate`, `$resolve`, and watcher reconciliation batches (STORAGE.md section 7.8). Watcher batches that arrive before `$hello` succeeds are dropped; the rescan queued by `$hello` covers them.
2. **Exceptions** handled off the writer thread: `$hello` (before the writer starts), `$ping`, `$cancel`, `$open`, `$close` (on the reader thread), and the read-only long calls `verify` and `searchCandidates` (on a worker thread, over a snapshot or the live folder; they may observe a concurrent change and say so in their result).
3. **One stdout writer**. A request's frames are emitted in this order: its `evt` frames, then its `res` frame. `progress` frames of a request come before its `res`. Events of different mutations appear in mutation order. Watcher-caused events appear between requests, never inside one.
4. Responses of writer-thread requests are therefore in request order; responses of the exceptions in (2) can overtake. Clients match responses by `id`, never by position.
5. The host forwards each window's frames on **one** channel in stdout order ([DESKTOP.md](DESKTOP.md) section 8, "one ordered channel"). The client handles frames in arrival order: it calls event listeners synchronously for each `evt` frame and resolves a request's promise when its `res` frame arrives. Since all earlier `evt` frames were already dispatched, listeners have seen the events before the promise settles.
6. A request's own events are never delayed: they are written before its response even when other connections are slow.

## 7. Methods

Params and results are the JSON form of the TypeScript types in `packages/core/src/storage/types.ts` (camelCase, optional fields omitted when absent, `undefined` never sent). Ids are accepted in any case and returned upper-case, as STORAGE.md says.

### 7.1 StorageBackend mapping

| StorageBackend member | Method | Params | Result |
| --- | --- | --- | --- |
| `capabilities` | from `$hello` | — | — |
| `list(options)` | `list` | `{in?: "notes"\|"trash"}` | `NoteSummary[]` (a trashed note's `path` is its file in the trash, `.postapad/trash/notes/<ID>/<file name>`) |
| `read(id)` | `read` | `{id}` | `NoteRecord` |
| `readMany(ids)` | `readMany` | `{ids: string[]}` (≤ `maxReadMany`) | `(NoteRecord \| null)[]` |
| `create(text, options)` | `create` | `{text, group?}` | `NoteSummary` |
| `createMany(items, options)` | `createMany` | `{items: {text, group?}[], chunkSize?}` (≤ `maxBatchItems`) | `CreateManyResult[]` with `error` as a wire error (section 8) |
| `write(id, text, {expectedRev})` | `write` | `{id, text, expectedRev}` | `NoteSummary` |
| `move(id, group, options)` | `move` | `{id, group, expectedRev?}` | `NoteSummary` |
| `trash(id, options)` | `trash` | `{id, expectedRev?}` | `NoteSummary` |
| `restore(id, options)` | `restore` | `{id, expectedRev?}` | `NoteSummary` |
| `purge(id, options)` | `purge` | `{id, expectedRev?}` | `null` |
| `listGroups()` | `listGroups` | `{}` | `string[]` |
| `createGroup(path)` | `createGroup` | `{path}` | `null` |
| `renameGroup(from, to)` | `renameGroup` | `{from, to}` | `null` |
| `deleteGroup(path)` | `deleteGroup` | `{path}` | `null` |
| `trashGroup(path)` | `trashGroup` | `{path}` | `GroupTrashResult` |
| `putBlob(noteId, name, data, options)` | `putBlob` | `{noteId, name, bytes, type?}` (decoded ≤ `maxBlobBytes`; `type` missing = `""`) | `BlobInfo` |
| `getBlob(noteId, name)` | `getBlob` | `{noteId, name}` | `{bytes}` |
| `listBlobs(noteId, options)` | `listBlobs` | `{noteId, includeTrashed?}` | `BlobInfo[]` |
| `listAllBlobs(options)` | `listAllBlobs` | `{includeTrashed?}` | `(BlobInfo & {noteId})[]` (added later; an older sidecar answers `unknown-method`, which the client maps to `unsupported`) |
| `trashBlob(noteId, name)` | `trashBlob` | `{noteId, name}` | `BlobInfo` |
| `restoreBlob(noteId, name)` | `restoreBlob` | `{noteId, name}` | `BlobInfo` |
| `readVaultFile(name)` | `readVaultFile` | `{name}` | `VaultFileRecord` |
| `writeVaultFile(name, text, options)` | `writeVaultFile` | `{name, text, expectedRev: string \| null}` | `VaultFileRecord` |
| `listVaultFiles(dir)` | `listVaultFiles` | `{dir: "skills" \| "skills-removed"}` | `VaultFileRecord[]` |
| `trashVaultFile(name, options)` | `trashVaultFile` | `{name, expectedRev: string}` | `VaultFileRecord` |
| `listRevisions(noteId)` | `listRevisions` | `{noteId}` | `RevisionHistory` |
| `readRevision(noteId, revisionId)` | `readRevision` | `{noteId, revisionId}` | `RevisionRecord` |
| `saveRevision(noteId, options)` | `saveRevision` | `{noteId, reason?: "auto" \| "manual" \| "before-ai", retention?, authors?}` (`reason` missing = `auto`) | `SaveRevisionResult` |
| `restoreRevision(noteId, revisionId, options)` | `restoreRevision` | `{noteId, revisionId, expectedRev, retention?, authors?}` | `RestoreRevisionResult` |
| `watch(listener)` | none: client-local fan-out of `evt` frames | — | — |
| `close()` | none on the wire from the renderer: the client asks its host to `$close` its connection; afterwards every call fails locally with `unavailable` | — | — |

Client-side rules that keep the StorageBackend contract exact:

- **`readMany` size**: the client splits `ids` into calls of at most `maxReadMany` ids. If the sidecar's answer would exceed `maxFrameBytes` it answers `too-large` (section 3) and the client retries that call with half the ids (down to one id; one note larger than the frame limit cannot exist, see `maxNoteBytes`). The joined result keeps request order.
- **`createMany` and `onChunk`**: the client sends calls of at most `maxBatchItems` items and calls `onChunk(handled, total)` for every `progress` frame (with `handled`/`total` translated to the whole job). A folder vault commits each item on its own (a file creation is the commit); `chunkSize` (default 100, clamped to 1 … 1000) only groups progress frames and event delivery: the events of a chunk are written together, after its last item, before its `progress` frame. Items repeating an id of an earlier item of the same job fail with `already-exists` whether or not the earlier item was in the same call, because it is stored by then.
- **`putBlob` copy semantics**: the client encodes the bytes before the call returns control to the caller, so later mutation of the caller's array has no effect. `getBlob` returns a new `Uint8Array`.
- **Revision `retention`** must be exactly `{keepAllDays, dailyDays, cap}` with integers from 0 to 2^32 − 1, else `bad-params` (main's validator applies the same rule). The in-memory and IndexedDB backends reject the same values with `invalid-input` before saving anything, and the conformance suite holds every backend to it. The sidecar runs the same planner rules as `planRetention` in `@postapad/core`.
- **Revision `authors`** (STORAGE.md section 3) must be a list of at most 64 objects with exactly `kind` (`device`, `external`, `server`), `deviceId` (`null` or a non-empty string of at most 128 UTF-8 bytes) and `name` (a string of at most 256 UTF-8 bytes), else `bad-params` (main's validator uses `revisionAuthorsProblem` from `@postapad/core`, the same rule). The param is new without a `sidecarApi` change: a sidecar that accepts it lists `"revisionAuthors": true` in `$hello`. An older sidecar (and the main process shipped with it) rejects unknown params, so the client checks `authors` itself (`invalid-input`) and leaves the field out unless the flag is true; those revisions then have no authors. `RevisionInfo` results carry `authors` only when there are any, an optional result field older clients ignore.
- **Revision reason `before-ai`** (STORAGE.md section 3) is new without a `sidecarApi` change: a sidecar that accepts it lists `"revisionBeforeAi": true` in `$hello`. An older sidecar (and its main process) answers `bad-params`, so the client sends `manual` instead unless the flag is true; that revision is then labelled `manual`, which retention keeps the same way.
- **`readLedger`, and `ledgerStatus` while appending is off** (section 7.2) are new without a `sidecarApi` change: a sidecar that has them lists `"ledgerRead": true` in `$hello`. An older sidecar answers `ledgerStatus` with `null` while appending is off and has no `readLedger`, so the client fails `readLedger` locally with `unsupported` (the app then verifies a folder vault with `ledgerVerify` only) and takes the ledger id from the device's memory (below).
- **History ledger id**: the sidecar forgets the ledger when it stops; the device keeps its ledger id and on/off state per vault in its own storage (LEDGER.md 4.1; the desktop app: localStorage `postapad:ledger:<vault id>`). After every start of the engine the client's first call names the ledger remembered as on (`ledgerEnable` with its id). `setLedgerEnabled(true)` continues the known ledger (`ledgerEnable` with its id, then `ledgerBackfill`, LEDGER.md 4.5) and starts a new one only when the device has none or its file is gone (`not-found`); the same state again is a no-op.
- **Vault folder `skills-removed`** of `listVaultFiles` (STORAGE.md section 3) is new without a `sidecarApi` change and without a flag. An older sidecar (and its main process) answers `bad-params`, which reaches the app as `invalid-input`; the app then shows no removed skills.
- **Text checks**: the client rejects text that is not well-formed Unicode locally with `invalid-input` (section 3), so such text never reaches the wire.

### 7.2 Desktop-only methods (renderer may call)

| Method | Params | Result | Notes |
| --- | --- | --- | --- |
| `verify` | `{}` | `VerifyReport` | Worker thread; cancellable. As built: one scan of the folder; findings `foreign-<reason>` (one per foreign file, reasons as in STORAGE.md section 7.4) and `recovered-file` (one per file under `.postapad/recovered/`); `progress` frames while it reads: a count frame `(handled, total)` at least every 100 ms or 1 %, and a count-less `(0, 0)` liveness frame about once a second while the folder is walked before the total is known (a fast verify sends none of the latter); the cancel flag is checked after the scan; `changedDuringCheck` is always `false`. |
| `searchCandidates` | `{text}` | `{ids: string[] \| null}` | A superset of the notes whose text contains a match for the query under the TypeScript search semantics; `null` = "no prefilter, search everything". Worker thread; cancellable. As built there is no candidate index (`textSearch: false`) and the answer is always `{"ids":null}`. |
| `listForeign` | `{}` | `ForeignFile[]` | Capability `foreignFiles`. Files the vault shows but that are not notes (STORAGE.md section 7.4). Runs on the writer thread; cancellable. |
| `readForeign` | `{path}` | `{path, text, rev, size, modifiedAt, readOnly}` | `path` vault-relative; `readOnly` as for notes. Never writes. |
| `ledgerStatus` | `{}` | `{ledgerId, enabled, head: {seq, entryHash}, headAt, receipt} \| null` | Capability `ledger` (tamper-evident history, LEDGER.md). This device's ledger in this session: the one appended to (`enabled: true`) or, after `ledgerDisable`, the one appended to before (`enabled: false`; head read from the file, the head of its verified prefix). `null` while the session has had no ledger (the state after every open). `receipt` is the "Copy head receipt" line (LEDGER.md 5.1). Sidecars without `ledgerRead` answer `null` while appending is off and send no `enabled`. |
| `ledgerEnable` | `{ledgerId?}` | `{status, created, appended}` | Capability `ledger`; a write (`read-only` in a read-only vault). With `ledgerId` (the id the device keeps in its own settings) appending continues `.postapad/ledger/<ledgerId>.ledger`: nothing is written, the chain must be intact (`unavailable` otherwise), and a missing file is `not-found`. Without it, appending that is on stays as it is (nothing is written), and a ledger this session turned off is continued the same way; only a session without a ledger creates a new one, in one atomic file write: `genesis`, then one `backfill` line per present revision (LEDGER.md 4.5). `status` is the `ledgerStatus` result. While appending is on, `saveRevision`, `restoreRevision` and `purge` append their lines (LEDGER.md 4.3): after the revision index is on disk, before pruned texts or a purged note's files are removed, in one synced write; the head is checked before the revision is written, so a damaged ledger fails the call before anything changes. |
| `ledgerDisable` | `{}` | `null` | Capability `ledger`. Stops appending; the ledger file stays and the session keeps its id (`ledgerStatus`, `readLedger`). |
| `readLedger` | `{ledgerId?}` | `{ledgerId, text}` | Capability `ledgerRead`. The ledger file `.postapad/ledger/<ledgerId>.ledger` as stored, every line followed by LF; without `ledgerId` this session's ledger (on or off). `not-found` when the session has no ledger or the file is missing; `invalid-input` for an id that is not an upper-case ULID. A byte that is not UTF-8 arrives as U+FFFD (a ledger is printable ASCII, so a verifier still reports `bad-bytes` there). Never writes; works in a read-only vault. |
| `ledgerBackfill` | `{}` | `{status, created, appended}` | Capability `ledger`; a write. Brings the ledger being appended to up to date after the setting was off (LEDGER.md 4.5): per note in ascending id order, a `purge` (no revision left) or one `prune` per recorded revision that is gone, then a `backfill` per present revision without a standing entry of the same text hash. `not-found` while appending is off. |
| `ledgerVerify` | `{anchors?: string[], noteIds?: string[]}` (each ≤ `maxReadMany`) | vault report (LEDGER.md 6.6) | Capability `ledger`. Runs `verifyVault` over every `.postapad/ledger/*.ledger`, the revisions in `.postapad/revisions/` and the notes outside the trash. Anchors are the given receipts, then one per `.postapad/ledger/<ledgerId>.head` file. Works with appending off and in a read-only vault. Same result as `postapad ledger verify <vault>`. |
| `adoptForeign` | `{path, text, expectedRev}` | `NoteSummary` | Replaces the foreign file at `path` with `text`, which must carry a valid id not used by any note (`invalid-input`, `already-exists`). `expectedRev` is the foreign rev last read (`conflict` otherwise). The file keeps its name and folder; the client builds `text` with the TypeScript format code (frontmatter insertion per FORMAT.md §4), so format logic stays in one place. Emits `note`/`created` and `foreign`/`changed`. |

### 7.3 Host methods (`conn: 0` only)

| Method | Params | Result |
| --- | --- | --- |
| `$hello` | section 5.1 | section 5.1 |
| `$open` / `$close` | `{conn}` | `null` |
| `$cancel` | `{conn, id}` | `null` (always; best effort) |
| `$ping` | `{}` | `null` (liveness, section 9.2) |
| `$locate` | `{id}` | `{path, trashed}`: the vault-relative path of the note's file (for "Show in Explorer"; for a trashed note its file under `.postapad/trash/`); the host joins it to the root it already knows and checks confinement again. |
| `$resolve` | `{path}` | `{id: string \| null}`: the note id of the file at a vault-relative path (for opening a `.md` file from the OS). |
| `$serve` | `{op, ...}` (below) | the embedded server of the open vault (DESKTOP.md section 18); `unsupported` when the binary is built without the `server` feature |

`$serve` operations (each answers on its own thread, never on the writer, so a slow start or stop does not hold up storage requests):

| `op` | Params | Result |
| --- | --- | --- |
| `start` | `{op, bind, dataDir}`: `bind` a socket address (`127.0.0.1:8787`, `[::1]:8787`, `0.0.0.0:8787`, or an address in 100.64.0.0/10 or fd7a:115c:a1e0::/48), `dataDir` an absolute folder outside the vault; no other key | the status below. Any other address, a relative folder or an extra key is `bad-params`; a taken port is `already-exists`; a folder or listener that cannot be used is `unavailable`. A running server is stopped first (as `stop`), so a new `start` replaces the address. |
| `stop` | `{op}` | the status below (not running). Closes the listener and every session, then writes the server's pending live-note text through the writer before it answers. Stopping a server that is not running is not an error. |
| `status` | `{op}` | `{running, address, fingerprint, vault}`: `address` and `fingerprint` are `null` while stopped; `vault` is the vault id devices open (the vault's id, lower case). |
| `admin` | `{op, method, params?}` | the result of SERVER.md section 5.4's owner `method` (`invites.*`, `members.*`) on this vault, run locally for the desktop user, never over the network. Errors carry the server's codes (`not-found`, `bad-params`, ...); `unavailable` while the server is stopped. The `owner` role is refused (`bad-params`): the desktop user is the vault's only owner. |

Relayed devices (the paired-device relay option of SERVER.md section 4): the page authenticates a paired device's Noise key against its pairing record, carries its session messages, and the server runs the device's session with that key as its identity (a member gets its role; any other key can only redeem an invite). Messages are base64 of one `rpc` fragment, sync frame, awareness update or policy message.

| `op` | Params | Result |
| --- | --- | --- |
| `peer-open` | `{op, peer}`: `peer` 64 hex digits (a Noise public key) | `{session}`. `bad-params` for a malformed key, `rate-limited` when this key's sessions or the invite attempts are used up, `unavailable` while the server is stopped. |
| `peer-send` | `{op, session, channel, data}`: `channel` one of `rpc`, `sync`, `awareness`, `policy`; `data` base64, at most 1 MiB | `{}`; `not-found` once the session ended. |
| `peer-poll` | `{op, session, waitMs?}` (at most 2000) | `{messages: [{channel, data}], closed}`: waits for the first message, then returns what is already queued (at most 512 KiB). `closed` is true when the session ended (a removed member, a rejected invite, the server stopping); the session is then gone (`not-found`). |
| `peer-close` | `{op, session}` | `{}`. Ends the session; stopping the server ends all of them. |

While the server runs it queues remote devices' requests on the same writer thread as everything else (section 6). Their events go to stdout with `cause` = `DIRECT_CONN` (2147483647, never a real connection), so every window treats them as external; events caused by the host's connections, host methods and the watcher go to the server too, so its devices see them. When stdin closes, the server is stopped as by `stop` before the writer ends (section 2.1). The method is optional for a client (old clients never send it), so it does not change `sidecarApi` (section 14).

Unknown method: `unknown-method`. A `$` method on another connection: `unknown-method` (the renderer must not learn which host methods exist).

### 7.4 Shared wire types not in `types.ts`

```ts
type ForeignReason =
  | "no-frontmatter" | "no-id" | "invalid-id" | "invalid-frontmatter"
  | "duplicate-id" | "invalid-location" | "too-large";
interface ForeignFile {
  path: string;            // vault-relative, "/"-separated
  reason: ForeignReason;
  textId: string | null;   // the id written in the file, if any (for duplicate-id: the duplicated id)
  size: number; modifiedAt: number; title: string | null; rev: string;
}
interface VerifyReport {
  checked: number;                         // files looked at
  problems: { path: string | null; kind: string; message: string }[];
  changedDuringCheck: boolean;             // the vault changed while verify ran
}
```

`VerifyReport.kind` values are the finding kinds of the CLI `verify` command (one list, defined in its source and documented in its `--help`).

## 8. Errors

Error object: `{"code": string, "message": string, "currentRev"?: string | null, "detail"?: string}`.

| Code | Source | Client maps to `StorageError` code |
| --- | --- | --- |
| every STORAGE.md §5 code | storage semantics | the same code |
| `bad-frame` | unparseable frame | `invalid-input` |
| `bad-params` | params of the wrong shape, unknown fields, out-of-range numbers | `invalid-input` |
| `too-large` | frame over `maxFrameBytes` | `invalid-input` |
| `unknown-method` | no such method (or host method on a renderer connection) | `unsupported` |
| `not-ready` | before `$hello` | `unavailable` |
| `cancelled` | `$cancel` hit a cancellable call | `unavailable` (only `verify`, `searchCandidates`, `listForeign`, which are not StorageBackend calls) |
| `internal` | a bug that did not crash the process | `unavailable` |

`detail` (optional, for diagnostics and UI hints; never needed for correctness): `locked` (another program holds the file, after retries), `disk-full`, `permission`, `vault-missing` (reserved, see section 9.3), `name-too-long`, `path-too-long`, `note-too-large`, `busy` (too many in-flight requests on the connection, section 9.4), `outcome-unknown` and `sidecar-exited` (set by the host, section 10), `io`.

OS error mapping in the vault: disk full → `quota-exceeded`/`disk-full`; note text over `maxNoteBytes` → `quota-exceeded`/`note-too-large`; permission denied on a file → `read-only`/`permission`; a sharing violation still present after retries → `unavailable`/`locked`; other I/O → `unavailable`/`io`. A vault root that disappeared surfaces as one of these (usually `not-found` or `unavailable`/`io`); a dedicated `vault-missing` state is not built yet.

Errors the host writes itself (same `res` shape, on the window's channel): `unavailable`/`busy` ("too many requests in flight") when the connection is at `maxInFlightPerConn` in main, before anything is sent; `bad-frame` ("request id is already in flight") for a renderer id that is still pending; `unavailable`/`outcome-unknown` ("storage engine stopped") for every request in flight when the sidecar stops; `unavailable`/`sidecar-exited` ("storage engine is not running") for a request while it is down. Main's own parameter fence ([DESKTOP.md](DESKTOP.md) section 7) answers `bad-params` for shapes the sidecar would answer otherwise: for example text over `maxNoteBytes` (sidecar: `quota-exceeded`/`note-too-large`) or a path with a `..` segment (sidecar: `invalid-input`). Both reach the app as a `StorageError`.

`message` is plain English for logs and developer tools. It never contains note text, titles, file or folder names, or absolute paths.

## 9. Cancellation, progress, liveness and limits

### 9.1 Cancellation

Only `verify`, `searchCandidates` and `listForeign` are cancellable. `$cancel {conn, id}` sets that request's cancel flag; the worker checks it between files and answers `cancelled`, or its normal result if it finished first. **Mutations are never cancellable**: once a mutation is queued it runs to completion, so a cancel can never leave half a rename. `$close` of a connection does not cancel either.

### 9.2 Liveness

There are no per-request deadlines that decide correctness. The host only detects a hung sidecar: while at least one request is in flight and no frame of any kind has arrived for 60 s, the host sends `$ping`; if nothing arrives within another 30 s it kills the process and treats it as crashed (section 10). Long calls keep the stream alive with `progress` frames (`createMany` once per chunk; `verify` as in its row above, so a `verify` of a very large vault on a slow volume keeps re-arming the host's quiet period). Any frame, a `progress` frame included, resets the host's quiet period.

Host timers (Electron main, `apps/electron/src/main/sidecar/host.ts`): handshake 60 s after the spawn or the last `opening` frame; liveness 60 s + 30 s as above; quit grace 5 s after closing stdin; requests slower than 250 ms are logged (method and time only). None of them orders anything.

### 9.3 Status frames

`{"t":"status","vault":"ok"|"missing"|"read-only","watcher":"ok"|"degraded"|"off"}` is sent when either value changes (and once right after `$hello` succeeds).

As built:

- After `$hello`: `vault` is `read-only` for a read-only vault, else `ok`; `watcher` is `ok` with a working OS watcher, `degraded` when the OS watcher could not start and polling runs instead, `off` with `--no-watch`.
- Later: `watcher: "degraded"` when the OS watcher fails while running; the sidecar rescans, sends `reset`, and continues with a polling scan every 5 s. Nothing switches it back to `ok` within one process.
- `vault: "missing"` is reserved and never sent in `sidecarApi` 1 (the plan: every request fails with `unavailable`/`vault-missing` while the root is gone, then rescan and `reset` when it is back). `off`: no external-change detection; the client should show that edits made by other programs appear after "Reload vault".

### 9.4 Limits and in-flight lanes

Reported in `$hello` (`limits`), the same numbers in Rust (`protocol::Limits::default`, `postapad_vault::api`) and TypeScript (`DEFAULT_LIMITS`):

| Limit | Value | Checked by |
| --- | --- | --- |
| `maxFrameBytes` | 64 MiB (67 108 864) including the newline | sidecar reader (`too-large`, process continues), sidecar writer (section 3), main |
| `maxNoteBytes` | 16 MiB of UTF-8 | main (`bad-params`), vault (`quota-exceeded`/`note-too-large`) |
| `maxBlobBytes` | 32 MiB decoded | main (`bad-params`), vault |
| `maxBatchItems` | 1 000 `createMany` items per call | main and sidecar (`bad-params`); the client splits larger jobs |
| `maxReadMany` | 1 000 ids per call | main and sidecar (`bad-params`); the client splits |
| `maxInFlightPerConn` | 256 requests of one connection without a response | main and sidecar: `unavailable`/`busy`, nothing done |

Other fixed limits: request ids 1 … 2^53 − 1; connections 1 … 2^31 − 1; `chunkSize` 1 … 1 000 (default 100); a vault-relative path ≤ 1 024 UTF-8 bytes, a segment ≤ 255 (section 12); `expectedRev` ≤ 64 characters (main).

**Lanes** (client, `packages/sidecar-client/src/gate.ts`): the client keeps well below `maxInFlightPerConn` with two FIFO lanes per connection, so a burst of reads can never hold back a save. Writes (`create`, `createMany`, `write`, `move`, `trash`, `restore`, `purge`, the group, blob, vault-file and revision mutations, `adoptForeign`) get `max(1, min(16, floor(max / 8)))` slots, reads get `max(1, min(64, max − writes − 16))`; with 256 that is 16 and 64. A `busy` answer is retried after 25 ms, doubling up to 800 ms, at most 10 times; retrying is safe because a busy request was refused before anything happened.

## 10. Crash and restart

The sidecar is crashed when its stdout ends, the process exits unexpectedly, or the liveness check fails.

Host (Electron main) duties, in this order:

1. For every in-flight request, synthesize `{"t":"res","id":…,"conn":…,"ok":false,"error":{"code":"unavailable","detail":"outcome-unknown","message":"storage engine stopped"}}` to its window. A mutation in flight may or may not have reached the disk.
2. Send `{"t":"link","state":"down","epoch":n}` to every window (host frame, see [DESKTOP.md](DESKTOP.md)). Windows show the read-only banner; unsaved text stays in the app's existing pending-save mirror.
3. Restart with backoff 1, 2, 4, 8, 16, 30, 30 … s. After 5 crashes within 10 minutes stop and show an error dialog with the log folder. Exit codes 2, 3, 4 are not restarted (section 2.1).
4. After a successful `$hello`, re-open the same connection numbers and send `{"t":"link","state":"up","epoch":n+1}`.
5. When the host stops for good (step 3, a protocol mismatch), send `{"t":"link","state":"dead","epoch":n}`. Nothing follows: the client fails every request and every wait for a restart with `unavailable`. The first `$hello` of a start must arrive within 60 s of the spawn or of the last `opening` frame (section 5.3); otherwise the host kills the process and the start fails (the app offers Retry / Choose another folder / Quit).

Client duties:

- On `link down`: reject nothing more (the host already did), refuse new calls locally with `unavailable` until `up`.
- On `link up` with a new epoch: deliver one `{"kind":"reset","origin":"external"}` event to listeners (events during the downtime are lost), then accept calls again.
- **Outcome unknown**: a mutation rejected with `outcome-unknown` must be resolved by reading, never by blind retry: after `up`, `read` the note. A `write` whose text is now stored succeeded (adopt the new rev); otherwise retry it with the new rev only if the stored text still equals the text the write was based on, else it is an ordinary conflict. `create` with `already-exists` after an unknown outcome succeeded if the stored text equals the sent text. The web app's pending mirror already holds the text, so nothing is lost either way.

Shutdown: the host closes stdin. The sidecar finishes queued requests, writes their responses, flushes, releases the lock and exits 0. If it has not exited 5 s after EOF, the host kills it. Because the sidecar also exits on stdin EOF, a crash of the host ends the sidecar too.

Sidecar durability guarantee: a crash at any instant leaves every note file with either its old or its new bytes (STORAGE.md section 7.6), never a mix and never missing. A `res` with `ok: true` for a mutation is written only after the data is on disk (file data synced, then renamed).

## 11. Folder vault on disk

Moved to [STORAGE.md](STORAGE.md) section 7 (7.1 layout and scan index, 7.2 `vault.json`, 7.3 notes and revs, 7.4 foreign files, 7.5 trash, groups, attachments and vault files, 7.6 atomic writes and recovery, 7.7 lock, 7.8 watcher and external changes, 7.9 revisions). The section number is kept so references stay valid.

## 12. Path confinement

Every path the sidecar touches is built from the canonical vault root plus validated segments. No input string is ever passed to the OS as a path.

### 12.1 Input rules (all vault-relative inputs: `group`, `from`, `to`, `path`, attachment `name`, vault file `name`)

Rejected with `invalid-input`:

1. Empty string where a segment is required; a leading or trailing `/`; an empty segment (`a//b`).
2. A segment `.` or `..`.
3. A backslash `\` anywhere; a `:` anywhere (drive letters, NTFS alternate data streams); NUL or any control character U+0000–U+001F, U+007F–U+009F.
4. Anything that looks absolute: starts with `/`, `\\`, `//`, `\\?\`, `\\.\`, or a drive letter `X:`.
5. The group segment rules of STORAGE.md (no leading `.`, no leading/trailing whitespace, no trailing `.`, none of `< > : " / \ | ? *`, ≤ 255 UTF-8 bytes, not a Windows device name, root `attachments` reserved).
6. A whole relative path longer than 1 024 UTF-8 bytes (`detail: path-too-long`). The sidecar uses the platform's long-path support for the absolute path; it never shortens a name.

### 12.2 Resolution rules

1. The root is canonicalized once at start (it may itself be a link). All later paths are `root.join(seg1).join(seg2)…` from validated segments; the result is never canonicalized again and never compared as a string prefix.
2. Before opening or creating anything, each existing component below the root is checked with `symlink_metadata`: it must be a real directory (or, for the last component, a real file). A symbolic link or junction (on Windows a name-surrogate reparse point, which the standard library reports as a symlink; verify with a test) fails with `invalid-input`. Links are never followed and never created.
3. Existing names are found by listing the parent folder and comparing NFC + case folding, not by trusting a lookup of the requested spelling. When the OS reports "already exists" for a name the listing did not contain (a Windows 8.3 short-name alias such as `GROUPN~1`), the request fails with `already-exists`; it never writes into the aliased folder.
4. Files are created with create-new semantics (`OpenOptions::create_new`), folders one level at a time with `create_dir`.
5. The scan never descends into links, `.postapad/`, root `attachments/`, or dot-folders, and never follows hard-link counts (hard links share content, not location; they cannot escape).
6. Absolute paths never appear in frames, results, errors or logs. Vault-relative paths appear only in results (`NoteSummary.path`, foreign files, verify findings), never in logs.

### 12.3 Required tests (Rust, temp folders, Linux and Windows CI)

Each must be rejected and must leave the vault unchanged:

`../x`, `a/../../x`, `a/./b`, `/etc`, `\\server\share\x`, `\\?\C:\x`, `C:\x`, `C:x`, `c:/x`, `a\b`, `a:b`, `a/b:stream`, `a\0b`, `a\u0001b`, `con`, `CON.txt`, `nul.md` as a group segment, `LPT9`, `a.`, `a `, ` a`, `.hidden`, `attachments` (root), `ATTACHMENTS/x` (root), `a//b`, `a/`, the empty string (where a segment is required), a 256-byte segment, a 1 025-byte path; percent-encoded forms are **not** decoded (`%2e%2e` is a literal valid name and must stay inside the vault); a symlink inside the vault pointing outside (group, note path, attachment folder, `.postapad/` itself); a junction to outside (Windows); a short-name alias of an existing folder (Windows, where 8.3 names are enabled); a case-only variant of an existing folder (reused, not duplicated); NFD spelling of an existing NFC folder (reused).

Also: a property test of random operation sequences asserting that no file outside the purged note's paths ever disappears, and a fault-injection test (an in-code hook that aborts between the steps of STORAGE.md section 7.6) asserting that every note file holds its old or its new bytes.

## 13. Fixtures and conformance

### 13.1 `fixtures/sidecar/` (language-neutral; mark `fixtures/sidecar/** -text` in `.gitattributes` so bytes stay exact)

```
fixtures/sidecar/
  golden/<kind>.ndjson          real frames, one file per frame kind (below)
  golden/vocabulary.json        every tag, state, error code, detail, event kind and change, method name
  frames/valid/<name>.json      {"direction":"to-sidecar"|"from-sidecar","frame":{...}}: one small case per shape
  frames/invalid/<name>.ndjson  one raw line that must be rejected
  frames/invalid/<name>.expect.json   {"code":"bad-frame"|"bad-params"|"too-large"|"unknown-method","id":<n>|null}
  sessions/<name>.json          scripted exchange against the real binary (below)
```

- **Golden frames** (`golden/`): cut from a real run of `postapad sidecar` over a vault named `회의록` with Korean folder and file names (`회의/2026/주간 회의 정리.md`, an attachment `화이트보드 사진.png`, a foreign file `그냥 메모.md`, 70 notes in `가져오기/` so the open reports progress, an external edit), plus a few frames a short run cannot produce (`busy`, `too-large`, `locked`, `reset`, `degraded`), written in the sidecar's exact key order. Files: `request.ndjson` (to the sidecar; one per method at least), `response.ndjson`, `error.ndjson`, `event.ndjson` (every event kind), `progress.ndjson`, `opening.ndjson` (with a liveness frame), `status.ndjson`, and the host's own frames `host-error.ndjson` and `link.ndjson`. Rust (`crates/postapad-sidecar/tests/golden.rs`) and TypeScript (`packages/sidecar-client/test/golden.test.ts`) decode every line into their typed frame and encode it back: sidecar frames byte for byte in both; requests byte for byte in TypeScript (whose encoder writes `id` first) and as equal JSON in Rust; `link` frames must not decode as sidecar frames. Both also compare their own constants and type unions with `vocabulary.json`, so a code, detail, event change or method added on one side only fails the other side's tests. Every response answers a golden request with the same `id` and `conn`. Timestamps, revs and the vault id are the real values of that run.
- Every method's request and every result shape appears in `frames/valid/` at least once (including base64 bytes, Korean text, CRLF text, `null` expectedRev, every error code).
- Rust (`crates/postapad-sidecar` tests) and TypeScript (`packages/sidecar-client` tests) parse every valid frame into their typed form, serialize it back and compare the JSON value with the original; every invalid frame must fail with the expected code.
- **Sessions**: `{"vault":null,"steps":[...]}` (every session starts from an empty temp folder; seed folders are not used yet) with steps `{"send":<frame>}`, `{"sendRaw":"<line>"}` (one raw line, for frames that must not parse), `{"expect":<pattern>}`, `{"expectAnyOrder":[<pattern>...]}`, `{"fs":{"write":"<rel path>","text":"..."}|{"remove":"<rel path>"}|{"rename":["<from>","<to>"]}}`. Patterns are frames where the string `"$any"` matches any value, `"$bind:<name>"` captures a value and `"$ref:<name>"` must equal a captured one. Waiting for an `expect` after an `fs` step uses a deadline only to fail the test, never to order steps. Both the Rust binary test and the TypeScript client test run every session.
- On-disk cases (Korean and NFD names, CRLF and BOM notes, a note without frontmatter, a duplicate id, an invalid-UTF-8 file, a trashed note with `trash.json`, attachments with and without metadata, a leftover `.postapad/tmp` file) are covered by the temp-folder unit tests of `crates/postapad-vault`, not by seed folders.

### 13.2 StorageBackend conformance against the real binary

`packages/sidecar-client` runs `defineStorageConformance` with this harness:

| Harness member | Implementation |
| --- | --- |
| `create()` | make a temp folder; spawn `<bin> sidecar --vault <tmp> --create`; `$hello`; `$open {conn:1}`; return a `SidecarBackend` on conn 1 |
| `peer(b)` | `$open` the next conn on the same process; return a second `SidecarBackend` |
| `reopen(b)` | close every backend of that process, close stdin, wait for exit 0, spawn again on the same folder, `$hello`, `$open {conn:1}` |
| `dispose(bs)` | ensure the process has exited; remove the temp folder |

- Binary: `POSTAPAD_BIN` or `target/debug/postapad[.exe]`. Missing binary: skip with a clear message locally; **fail** when `CI` is set.
- The Node stdio transport lives in the package's test folder; `src/` stays pure TypeScript with the transport injected.
- Runs on Linux and Windows CI. Capability flags decide which groups run; a group whose capability is not yet implemented reports `unsupported` until that part lands.
- Additional sidecar-only tests in the same package: events precede the response across two connections; `origin` is `local` only for the causing connection; external edit by writing the temp folder directly produces an `external` `updated` event and no event for the app's own writes; killing the process during `createMany` then restarting leaves every created file complete and the rest absent; `outcome-unknown` handling of the client (section 10); oversize and malformed frames answered while the process stays up.

## 14. Versioning

- `sidecarApi` is an integer, currently 1. It increases when a method, parameter, result field, error code or ordering rule changes in a way an older client could misread, or when a new required method appears. Adding a capability-gated method or an optional result field with an old-client-safe meaning does not require it, but a new capability flag is still listed in `$hello`.
- The host accepts a range (`accept`). The desktop app ships the sidecar with the same installer, so the range is normally one value; the check guards development builds and future separately updated web layers.
- On-disk formats carry their own version (`postapadVault`, `trash.json` `v`, `blobs/*.json` `v`, `index.json` `v`). A sidecar that finds a newer version of any of them opens the vault read-only.
- The note file format is FORMAT.md's; the sidecar never rewrites notes for format reasons.

## 15. Types

The implementations are the reference; this table says where each part lives. There is no code generator (no new dependency): the two sides are kept equal by the fixtures of section 13.

| Part | TypeScript (`packages/sidecar-client/src/protocol.ts`, pure TS) | Rust |
| --- | --- | --- |
| Version, limits | `SIDECAR_API`, `SidecarLimits`, `DEFAULT_LIMITS` | `protocol::SIDECAR_API`, `protocol::Limits` (`postapad-sidecar`); `api::MAX_*` (`postapad-vault`) |
| Request envelope | `RequestFrame`, `encodeRequest`, `decodeRequestLine` (main's checks) | `protocol::RequestFrame`, `protocol::parse_request`, `protocol::recover_id` |
| Methods and params | `Methods`, `HostMethods`, `RENDERER_METHODS`, `CANCELLABLE_METHODS`, `validateParams` | `params::Params` (one typed struct per method), `params::METHOD_NAMES`, `Params::is_cancellable` |
| Sidecar frames | `SidecarFrame`, `decodeSidecarFrame` | `protocol::OutFrame`, `ResFrame`, `VaultState`, `WatcherState` |
| Host frames | `HostFrame` (`link`) | none (the sidecar never writes them) |
| Errors | `WireError`, `WireErrorCode`, `ProtocolErrorCode`, `ErrorDetail`; `storageCodeOf` (section 8 mapping) | `protocol::WireError`, `protocol::code::ALL`, `protocol::detail::ALL`; `api::ErrorCode`, `api::Detail` |
| Events | `WireEvent` (`StorageEvent` without `origin`, plus `foreign`) | `protocol::WireEvent` (wire), `api::WireEvent` (typed, in the vault) |
| Results | `NoteSummary`, `NoteRecord`, … from `@postapad/core`; `HelloResult`, `ForeignFile`, `ForeignRecord`, `VerifyReport` | `api::*::to_json` (`postapad-vault`); `protocol::HelloResult` |
| Vault API | — | `api::Vault` (writer thread), `api::VaultSnapshot` (worker threads) |

Known asymmetries, all intended: the Rust wire types keep `change` strings and result payloads as plain JSON values (the vault's own types are typed; the golden tests check the strings against `vocabulary.json`); the TypeScript `decodeSidecarFrame` checks shapes and tags but not `change` strings; main's `validateParams` adds a path and size fence that the sidecar does not have at the envelope level (section 8).
