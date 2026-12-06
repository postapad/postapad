# Postapad sidecar protocol and folder vault

Status: version 1 (`sidecarApi = 1`), draft until the first desktop release.
Audience: implementers of the Rust sidecar (`crates/postapad-vault`, `crates/postapad-sidecar`, `postapad sidecar`), the TypeScript client (`packages/sidecar-client`) and the Electron main process.

The desktop app keeps notes in a **folder vault**: a real folder of `.md` files. A Rust process, the **sidecar**, owns that folder. Electron main spawns it and talks to it over stdin/stdout. The renderer (the same web build as the PWA) sees a normal `StorageBackend` (`docs/STORAGE.md`) whose calls travel as frames through main to the sidecar.

Sources of truth, in order:

1. [STORAGE.md](../STORAGE.md) for what every storage operation means. This document never changes those semantics; it only says how a folder vault meets them and how calls travel.
2. This document for framing, methods, errors, lifecycle and the on-disk layout.
3. `fixtures/sidecar/` for golden frames and scripted sessions (section 13). The Rust and TypeScript implementations both run against them in CI; a protocol change updates this document, the fixtures and both implementations in one change.
4. Where this document is silent about a storage detail (check order, event order inside one call), the in-memory reference backend in `packages/core/src/storage/` decides, and the conformance suite pins it.

Contents: 1 Processes · 2 Launch · 3 Framing · 4 Frames · 5 Handshake and connections · 6 Ordering · 7 Methods · 8 Errors · 9 Cancellation, progress and liveness · 10 Crash and restart · 11 Folder vault on disk · 12 Path confinement · 13 Fixtures and conformance · 14 Versioning · 15 Type sketches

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
- **One sidecar per open vault.** A second sidecar on the same folder is refused by a lock (section 11.7).
- The sidecar opens no network sockets and reads no environment for configuration other than what section 2 lists.

## 2. Launch

```
postapad sidecar --vault <absolute dir> [--create] [--cache-dir <absolute dir>] [--log <error|warn|info|debug>]
```

| Argument | Meaning |
| --- | --- |
| `--vault` | Absolute path of the vault folder. The sidecar canonicalizes it once at start and confines every later path to it (section 12). A relative path is a usage error. |
| `--create` | Create the folder (one level, parent must exist) when it is missing. Without it a missing folder exits with code 3. |
| `--log` | stderr verbosity, default `info`. |

- stdin: request frames. stdout: sidecar frames only (nothing else is ever printed to stdout). stderr: log lines (section 2.2).
- The sidecar's working directory is irrelevant (the host sets it to the app's resource folder); it never resolves a relative path against it.
- Environment: none read except `RUST_BACKTRACE` (honoured by the runtime). In particular no env var can change the vault, the limits or the lock.

### 2.1 Exit codes

| Code | Meaning | Host reaction |
| --- | --- | --- |
| 0 | stdin reached end of file; everything flushed | normal |
| 2 | usage error | bug: show error, do not restart |
| 3 | vault cannot be opened (missing without `--create`, not a folder, no permission to list it) | show "vault not available", do not restart |
| 4 | vault is locked by another sidecar | show "vault open elsewhere", do not restart |
| 101 or abnormal termination | panic or crash | restart with backoff (section 10) |

A panic anywhere aborts the process (release profile `panic = "abort"`, or the writer thread's panic ends the process). The writer thread never catches a panic and continues, because its in-memory cache may then disagree with the disk. The disk is the truth; a fresh process rebuilds the cache from it.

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
- **Unknown fields**: rejected (`bad-params` for params, `bad-frame` for the envelope). Compatibility comes from the `sidecarApi` handshake, not from ignoring fields.

## 4. Frames

### 4.1 Host to sidecar: request

```json
{"id":17,"conn":1,"method":"write","params":{"id":"01JFD3Q8ZK7W2N5V9XGMRT4B6C","text":"---\n...","expectedRev":"5f0c..."}}
```

| Field | Rule |
| --- | --- |
| `id` | Integer 1 … 2^53 − 1. The host makes ids unique among its own in-flight requests (main renumbers renderer ids, see ELECTRON-SECURITY.md). |
| `conn` | Integer 0 … 2^31 − 1. Must be an open connection (section 5) or 0. |
| `method` | A name from section 7. `$` methods only with `conn: 0`. |
| `params` | Object; `{}` when the method has none. |

### 4.2 Sidecar to host

Every sidecar frame has a string tag `t`.

| `t` | Shape | Meaning |
| --- | --- | --- |
| `res` | `{"t":"res","id":17,"conn":1,"ok":true,"result":...}` | Success of request `id`. |
| `res` | `{"t":"res","id":17,"conn":1,"ok":false,"error":{"code":"conflict","message":"...","currentRev":"..."}}` | Failure (section 8). `id`/`conn` may be `null` only for `bad-frame`/`too-large`. |
| `evt` | `{"t":"evt","cause":1,"event":{"kind":"note","change":"updated","id":"...","rev":"..."}}` | A storage event, sent **once** for all connections. `cause` is the connection whose request caused it, or `0` for anything else (watcher, host method). The `event` object is a STORAGE.md event **without** `origin`; each client sets `origin = (cause === myConn) ? "local" : "external"`. |
| `progress` | `{"t":"progress","id":40,"conn":1,"handled":200,"total":1000}` | Progress of a long request (section 9). |
| `opening` | `{"t":"opening","done":300,"total":1500}` | Progress of the vault open (section 5.3). Only before the first `$hello` answer; no `id`/`conn`. |
| `status` | `{"t":"status","vault":"ok","watcher":"ok"}` | Vault-level state change (section 9.3). Sent once to everyone. |

The host forwards `evt` and `status` frames to every connection's window and `res`/`progress` frames to the window of `conn`, keeping stdout order per window.

Extra event kind beyond STORAGE.md (never passed to `StorageBackend` listeners; the client exposes it separately):

| `kind` | Fields | Meaning |
| --- | --- | --- |
| `foreign` | `change: "changed"` | The set or content of foreign files (section 11.4) changed; re-run `listForeign` if shown. |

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
                   "textSearch": false, "foreignFiles": true},
  "limits": {"maxFrameBytes": 67108864, "maxNoteBytes": 16777216, "maxBlobBytes": 33554432,
             "maxBatchItems": 1000, "maxReadMany": 1000, "maxInFlightPerConn": 256}
}
```

- `vault.id` is the ULID in `.postapad/vault.json` (section 11.2); `vault.name` is the folder's own name (never a path). `readOnly` is true when the folder is not writable; every mutation then fails with `read-only`.
- `capabilities` holds every `StorageCapabilities` flag plus protocol-only flags (`textSearch`, `foreignFiles`). A flag that is false or missing makes the related methods fail with `unsupported`.
- If `sidecarApi` is outside `accept`, the sidecar still answers; the **host** decides: it closes stdin and reports "the app and its storage engine do not match" (no data is touched).
- A second `$hello` fails with `bad-params`.

### 5.3 Opening progress

The vault is opened (lock, recovery, scan) before the sidecar reads its first request, so a large first scan is silent for as long as it lasts. The sidecar therefore writes typed `opening` frames on stdout while it opens: `done` of `total` files are accounted for (the total comes from the stat pass; files reused from the scan index count as done at once; a frame goes out about every 100 ms or 1 %). The last frame has `done == total`. Counted frames are sent only when at least 64 files have to be read, so a small or already indexed vault shows no progress bar. A read phase with fewer files still sends count-less liveness frames, at most one per second, so the host timer keeps running (the host does not show them). Liveness frames are independent of that: every phase whose cost grows with the vault (index load, trash pass, stat walk) also sends `{"t":"opening","done":0,"total":0}` at most once per second while it runs, so a slow volume keeps the host's timer alive even when nothing has to be read. A frame with `total` 0 carries no count: the host re-arms its timer and neither forwards nor shows it, and a fast open sends none. The sidecar sends nothing while a single file-system call blocks, so one call stalled for longer than the host's quiet period still times out. `opening` frames never follow the `$hello` answer. The alternative, answering `$hello` first and opening afterwards, was rejected: it would put a not-ready state into every method.

Host rules: the first `$hello` must arrive within 60 s of the spawn or of the last `opening` frame (counted or not), whichever is later, so a vault that keeps making progress never times out and a sidecar that goes quiet is given up on after 60 s (the start fails and the app offers Retry / Choose another folder / Quit). Nothing depends on stderr text. The host forwards the progress to the windows (ELECTRON-SECURITY.md section 6, `vault.onOpening`) and ignores late output of a process it already gave up on.

### 5.2 `$open` / `$close` (host)

- `$open {"conn": n}`: creates connection `n` (1 … 2^31 − 1, never reused within one sidecar process). Already open: `already-exists`.
- `$close {"conn": n}`: closes it. Requests of `n` already queued still run to completion (a mutation is never abandoned half way); their responses are still written and the host drops them. Later requests on `n` fail with `unavailable`.
- Events are not per connection, so opening and closing has no effect on event delivery other than who receives them in the host.

In tests, a conformance `peer()` is a second connection on the same sidecar; `reopen()` is a new sidecar process on the same folder.

## 6. Ordering

STORAGE.md requires that a local mutation's events are delivered before its promise resolves, in mutation order. Correctness never relies on timers; order comes from one queue and one output stream.

1. **One writer thread per vault** executes, in arrival order, every request that reads or changes vault state: all `StorageBackend` methods (reads included, so a read always sees every earlier write), `listForeign`, `readForeign`, `adoptForeign`, `$locate`, `$resolve`, and watcher reconciliation batches (section 11.8).
2. **Exceptions** handled off the writer thread: `$hello` (before the writer starts), `$ping`, `$cancel`, `$open`, `$close` (on the reader thread), and the read-only long calls `verify` and `searchCandidates` (on a worker thread, over a snapshot or the live folder; they may observe a concurrent change and say so in their result).
3. **One stdout writer**. A request's frames are emitted in this order: its `evt` frames, then its `res` frame. `progress` frames of a request come before its `res`. Events of different mutations appear in mutation order. Watcher-caused events appear between requests, never inside one.
4. Responses of writer-thread requests are therefore in request order; responses of the exceptions in (2) can overtake. Clients match responses by `id`, never by position.
5. The host forwards each window's frames on **one** channel in stdout order (ELECTRON-SECURITY.md, "one ordered channel"). The client handles frames in arrival order: it calls event listeners synchronously for each `evt` frame and resolves a request's promise when its `res` frame arrives. Since all earlier `evt` frames were already dispatched, listeners have seen the events before the promise settles.
6. A request's own events are never delayed: they are written before its response even when other connections are slow.

## 7. Methods

Params and results are the JSON form of the TypeScript types in `packages/core/src/storage/types.ts` (camelCase, optional fields omitted when absent, `undefined` never sent). Ids are accepted in any case and returned upper-case, as STORAGE.md says.

### 7.1 StorageBackend mapping

| StorageBackend member | Method | Params | Result |
| --- | --- | --- | --- |
| `capabilities` | from `$hello` | — | — |
| `list(options)` | `list` | `{in?: "notes"\|"trash"}` | `NoteSummary[]` |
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
| `putBlob(noteId, name, data, options)` | `putBlob` | `{noteId, name, bytes, type?}` (decoded ≤ `maxBlobBytes`) | `BlobInfo` |
| `getBlob(noteId, name)` | `getBlob` | `{noteId, name}` | `{bytes}` |
| `listBlobs(noteId, options)` | `listBlobs` | `{noteId, includeTrashed?}` | `BlobInfo[]` |
| `trashBlob(noteId, name)` | `trashBlob` | `{noteId, name}` | `BlobInfo` |
| `restoreBlob(noteId, name)` | `restoreBlob` | `{noteId, name}` | `BlobInfo` |
| `readVaultFile(name)` | `readVaultFile` | `{name}` | `VaultFileRecord` |
| `writeVaultFile(name, text, options)` | `writeVaultFile` | `{name, text, expectedRev: string \| null}` | `VaultFileRecord` |
| `listRevisions(noteId)` | `listRevisions` | `{noteId}` | `RevisionHistory` |
| `readRevision(noteId, revisionId)` | `readRevision` | `{noteId, revisionId}` | `RevisionRecord` |
| `saveRevision(noteId, options)` | `saveRevision` | `{noteId, reason?, retention?}` | `SaveRevisionResult` |
| `restoreRevision(noteId, revisionId, options)` | `restoreRevision` | `{noteId, revisionId, expectedRev, retention?}` | `RestoreRevisionResult` |
| `watch(listener)` | none: client-local fan-out of `evt` frames | — | — |
| `close()` | none on the wire from the renderer: the client asks its host to `$close` its connection; afterwards every call fails locally with `unavailable` | — | — |

Client-side rules that keep the StorageBackend contract exact:

- **`readMany` size**: the client splits `ids` into calls of at most `maxReadMany` ids and at most 16 MiB of summed known `size`. If the sidecar's answer would exceed `maxFrameBytes` it fails with `too-large` and the client retries that call with half the ids (down to one id; one note larger than the frame limit cannot exist, see `maxNoteBytes`). The joined result keeps request order.
- **`createMany` and `onChunk`**: the client sends calls of at most `maxBatchItems` items and calls `onChunk(handled, total)` for every `progress` frame (with `handled`/`total` translated to the whole job). A folder vault commits each item on its own (a file creation is the commit); `chunkSize` (default 100, clamped to 1 … 1000) only groups progress frames and event delivery: the events of a chunk are written together, after its last item, before its `progress` frame. Items repeating an id of an earlier item of the same job fail with `already-exists` whether or not the earlier item was in the same call, because it is stored by then.
- **`putBlob` copy semantics**: the client encodes the bytes before the call returns control to the caller, so later mutation of the caller's array has no effect. `getBlob` returns a new `Uint8Array`.
- **Revision `retention`** is passed through unchanged; the sidecar runs the same planner rules (`planRetention` in `@postapad/core`; the Rust twin must pass the same retention fixtures, section 13).

### 7.2 Desktop-only methods (renderer may call)

| Method | Params | Result | Notes |
| --- | --- | --- | --- |
| `verify` | `{}` | `VerifyReport` | Same findings as `postapad verify <dir>`; worker thread; cancellable; progress frames. |
| `searchCandidates` | `{text}` | `{ids: string[] \| null}` | Only with capability `textSearch`. A superset of the notes whose text contains a match for the query under the TypeScript search semantics; `null` = "no prefilter, search everything". Cancellable. |
| `listForeign` | `{}` | `ForeignFile[]` | Capability `foreignFiles`. Files the vault shows but that are not notes (section 11.4). |
| `readForeign` | `{path}` | `{path, text, rev, size, modifiedAt, readOnly}` | `path` vault-relative; `readOnly` as for notes. Never writes. |
| `adoptForeign` | `{path, text, expectedRev}` | `NoteSummary` | Replaces the foreign file at `path` with `text`, which must carry a valid id not used by any note (`invalid-input`, `already-exists`). `expectedRev` is the foreign rev last read (`conflict` otherwise). The file keeps its name and folder; the client builds `text` with the TypeScript format code (frontmatter insertion per FORMAT.md §4), so format logic stays in one place. Emits `note`/`created` and `foreign`/`changed`. |

### 7.3 Host methods (`conn: 0` only)

| Method | Params | Result |
| --- | --- | --- |
| `$hello` | section 5.1 | section 5.1 |
| `$open` / `$close` | `{conn}` | `null` |
| `$cancel` | `{conn, id}` | `null` (always; best effort) |
| `$ping` | `{}` | `null` (liveness, section 9.2) |
| `$locate` | `{id}` | `{path, trashed}`: the vault-relative path of the note's file (for "Show in Explorer"); the host joins it to the root it already knows and checks confinement again. |
| `$resolve` | `{path}` | `{id: string \| null}`: the note id of the file at a vault-relative path (for opening a `.md` file from the OS). |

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

`detail` (optional, for diagnostics and UI hints; never needed for correctness): `locked` (another program holds the file, after retries), `disk-full`, `permission`, `vault-missing`, `name-too-long`, `path-too-long`, `note-too-large`, `busy` (too many in-flight requests on the connection), `outcome-unknown` and `sidecar-exited` (set by the host, section 10), `io`.

OS error mapping in the vault: disk full → `quota-exceeded`/`disk-full`; note text over `maxNoteBytes` → `quota-exceeded`/`note-too-large`; permission denied on a file → `read-only`/`permission`; vault root gone → `unavailable`/`vault-missing`; a sharing violation still present after retries → `unavailable`/`locked`; other I/O → `unavailable`/`io`.

`message` is plain English for logs and developer tools. It never contains note text, titles, file or folder names, or absolute paths.

## 9. Cancellation, progress and liveness

### 9.1 Cancellation

Only `verify`, `searchCandidates` and `listForeign` are cancellable. `$cancel {conn, id}` sets that request's cancel flag; the worker checks it between files and answers `cancelled`, or its normal result if it finished first. **Mutations are never cancellable**: once a mutation is queued it runs to completion, so a cancel can never leave half a rename. `$close` of a connection does not cancel either.

### 9.2 Liveness

There are no per-request deadlines that decide correctness. The host only detects a hung sidecar: while at least one request is in flight and no frame of any kind has arrived for 60 s, the host sends `$ping`; if nothing arrives within another 30 s it treats the sidecar as crashed (section 10). Long calls keep the stream alive with `progress` frames (`createMany` per chunk, `verify` at least every 2 s of work).

### 9.3 Status frames

`{"t":"status","vault":"ok"|"missing"|"read-only","watcher":"ok"|"degraded"|"off"}` is sent when either value changes (and once right after `$hello` succeeds).

- `vault: "missing"`: the root folder disappeared (removable drive, network share). Every request fails with `unavailable`/`vault-missing` until it is back; the sidecar checks again before each request and on watcher activity, and then rescans and sends `reset`.
- `watcher: "degraded"`: the OS watcher failed or overflowed; the sidecar has rescanned (and sent `reset`) and continues with a polling scan. `off`: no external-change detection; the client should show that edits made by other programs appear after "Reload vault".

## 10. Crash and restart

The sidecar is crashed when its stdout ends, the process exits unexpectedly, or the liveness check fails.

Host (Electron main) duties, in this order:

1. For every in-flight request, synthesize `{"t":"res","id":…,"conn":…,"ok":false,"error":{"code":"unavailable","detail":"outcome-unknown","message":"storage engine stopped"}}` to its window. A mutation in flight may or may not have reached the disk.
2. Send `{"t":"link","state":"down","epoch":n}` to every window (host frame, see ELECTRON-SECURITY.md). Windows show the read-only banner; unsaved text stays in the app's existing pending-save mirror.
3. Restart with backoff 1, 2, 4, 8, 16, 30, 30 … s. After 5 crashes within 10 minutes stop and show an error dialog with the log folder. Exit codes 2, 3, 4 are not restarted (section 2.1).
4. After a successful `$hello`, re-open the same connection numbers and send `{"t":"link","state":"up","epoch":n+1}`.
5. When the host stops for good (step 3, a protocol mismatch), send `{"t":"link","state":"dead","epoch":n}`. Nothing follows: the client fails every request and every wait for a restart with `unavailable`. The first `$hello` of a start must arrive within 60 s of the spawn or of the last `opening` frame (section 5.3); otherwise the host kills the process and the start fails (the app offers Retry / Choose another folder / Quit).

Client duties:

- On `link down`: reject nothing more (the host already did), refuse new calls locally with `unavailable` until `up`.
- On `link up` with a new epoch: deliver one `{"kind":"reset","origin":"external"}` event to listeners (events during the downtime are lost), then accept calls again.
- **Outcome unknown**: a mutation rejected with `outcome-unknown` must be resolved by reading, never by blind retry: after `up`, `read` the note. A `write` whose text is now stored succeeded (adopt the new rev); otherwise retry it with the new rev only if the stored text still equals the text the write was based on, else it is an ordinary conflict. `create` with `already-exists` after an unknown outcome succeeded if the stored text equals the sent text. The web app's pending mirror already holds the text, so nothing is lost either way.

Shutdown: the host closes stdin. The sidecar finishes queued requests, writes their responses, flushes, releases the lock and exits 0. If it has not exited 5 s after EOF, the host kills it. Because the sidecar also exits on stdin EOF, a crash of the host ends the sidecar too.

Sidecar durability guarantee: a crash at any instant leaves every note file with either its old or its new bytes (section 11.6), never a mix and never missing. A `res` with `ok: true` for a mutation is written only after the data is on disk (file data synced, then renamed).

## 11. Folder vault on disk

### 11.1 Layout

```
<vault>/
  Shopping ideas.md                    notes: .md files at any depth (extension compared case-insensitively)
  work/meetings/2026-12-05 Standup.md  group = folder path ("work/meetings")
  attachments/<NOTE-ID>/<name>         attachments in use (FORMAT.md §5.1)
  .postapad/
    vault.json                         vault identity and settings (11.2)
    labels.json                        vault file (allowlist, STORAGE.md "Vault files")
    lock                               empty; held with an OS file lock while a sidecar runs (11.7)
    tmp/                               temporary files of atomic writes (11.6)
    blobs/<NOTE-ID>.json               attachment metadata: media type, trash state (11.5)
    trash/notes/<NOTE-ID>/<file name>  a trashed note's file, original name kept
    trash/notes/<NOTE-ID>/trash.json   {"v":1,"group":"work","fileName":"Shopping ideas.md","trashedAt":1764900000000}
    trash/attachments/<NOTE-ID>/<name> trashed attachments
    revisions/<NOTE-ID>/index.json     revision list and pruning records (11.9)
    revisions/<NOTE-ID>/<seq>.md       revision texts
    recovered/<time>/                  leftovers found at open (11.6); never deleted by the app
```

- Scanning skips `.postapad/`, `attachments/` at the root, every folder whose name starts with `.`, and every symbolic link or junction (section 12). Files that are not `.md` are ignored and never modified.
- Everything under `.postapad/` except `labels.json` and `vault.json` is created on demand. `.postapad/` is not a group.
- **Scan index** (outside the vault): a cache only, and device-local state, so it is never stored in the vault folder (a cloud client or git would carry it to other devices, and its timestamps are what this device observed). The sidecar keeps it at `<cache dir>/scan-index-<24 hex of SHA-256 of the canonical vault path>.json`. The cache dir is `--cache-dir <absolute dir>` or, by default, `%LOCALAPPDATA%\Postapad\scan-index` (Windows), `~/Library/Caches/Postapad/scan-index` (macOS), `$XDG_CACHE_HOME` or `~/.cache` + `/Postapad/scan-index` (other); with no usable cache dir there is no index. A library user that passes no cache dir gets none. A `.postapad/scan-index.json` left by an earlier version is deleted at open. Line 1 is a JSON header `{"version":1,"facts":"<parser version>","writtenAt":<ms>,"count":n,"check":"<fnv1a-64 hex of the body>"}`; the rest is a JSON array with one object per live note (`group`, `name`, `id`, `size`, `mtime`, `seen`, `hash`, `rev`, and the parsed list fields). Notes in the trash, foreign files and duplicates are not stored. At open the sidecar stats every `.md` file and reuses an entry whose relative path, size and modification time all match; every other file is read and hashed as in a scan without an index. `seen` is the file-system clock at the moment just before the file was read, taken as the modification time of a probe file written and removed in `.postapad` (so a network share whose server clock differs from ours cannot fool it). Only a writable vault that keeps an index probes: a read-only vault or one opened without a cache dir writes nothing for it, and a `clock.*.tmp` left by a crash is deleted at open. An entry whose `mtime` is within 2 s of its `seen` (or later) is never persisted or reused, because the timestamp may not have ticked between two edits; notes saved through the sidecar are therefore re-read at the next open. A missing file, a different `version`, a different `facts` value (`parser-<PARSER_VERSION>`, the `postapad-core` parser version, bumped with every parser change, so a changed parser never trusts older facts), a bad `check`, a wrong `count`, a file over 64 MiB, or any entry that does not parse (including an `id` that is not an uppercase ULID) discards the whole index, with the same result as no index. It is written on a background thread to `<name>.<token>.tmp` in the cache dir and renamed over the index, after open and after a reconciliation that changed the notes (at most once every 3 s); a failed write is ignored, leftover `.tmp` files are deleted at open, and closing the vault waits for a pending write. Nothing of it ever reaches `.postapad/tmp` or `recovered/`. Trust has one limit: an external edit that keeps both size and modification time (and is older than 2 s at the read) is invisible to an unforced scan until the file changes again. It is still never lost or blocking: every write, move and trash re-reads the note's own file, and a mismatch with the cache re-reads that file and answers `conflict` once; the retry with the new revision succeeds. The Windows file id is not stored.
- Device-local state (window layout, board positions, recent vaults) is not stored in the vault; it stays in the app's own storage.

### 11.2 `vault.json`

```json
{"postapadVault": 1, "id": "01JFD3Q8ZK7W2N5V9XGMRT4B6C", "fileNaming": "title", "renameOnTitleChange": true}
```

- Created at open when missing (the only write the sidecar does at open, besides moving leftovers, 11.6). If the folder is not writable the vault opens read-only and `vault.id` is a fresh random ULID for this process only: the host must not key long-lived state on it (`readOnly: true` tells it so).
- `postapadVault` greater than 1: the vault opens read-only (a newer app made it).
- `fileNaming` is one of FORMAT.md §5.3 (`title`, `title-id`, `date-title`, `id`); unknown or missing values mean `title`. Unknown keys are kept: the sidecar rewrites this file only through an exact-text read-modify-write that preserves other keys (it does not rewrite it in this version at all).
- A copied vault folder has the same `id` as its original. The id is a hint for device-local state, never a lock or a storage key on disk.

### 11.3 Notes and revs

- **Identity**: at scan, a file is a note when it has valid frontmatter with a valid `id` (FORMAT.md §3, §4) and is not too large (`maxNoteBytes`). The sidecar keeps an in-memory map id → file.
- **Rev** = 32 lowercase hex characters: the first 16 bytes of SHA-256 over
  `"postapad-note-rev-1" 0x00 group 0x00 state 0x00 file-bytes`,
  where `group` is the stored spelling (UTF-8) and `state` is `live` or `trash:<trashedAt>`. A rev therefore changes on every change of text, group or trash state, survives restarts, and is the same on every machine for the same state. Two equal revs of a note mean the same bytes, group and trash state, so a write based on such a rev can never overwrite a change it did not see.
  - Note for the conformance suite: its case "every change gets a new rev" currently requires *all* revs of a create → write → move → trash → restore sequence to differ; the restore returns the note to exactly its post-move state, so this rev repeats. STORAGE.md §4 only requires that a rev differs from the previous one. The case must check consecutive revs and "equal rev implies equal state" instead; that edit ships with the sidecar client (memory and IndexedDB backends still pass).
- **`modifiedAt`** = the file's modification time in ms. `move` and `restore` set it to the current time (best effort; a locked file keeps its time).
- **Summary fields** (`title`, `frontmatter`, `metadata`, `textId`, `readOnly`, `size`) come from `postapad-core` and must equal the TypeScript summary for the same text (the `fixtures/format/` corpus already guards the parser; the sidecar client conformance run guards the summary).
- **Text encoding**: bytes are returned exactly. Invalid UTF-8: `text` is the lossy decoding, `readOnly: "invalid-utf8"`, `size` is the byte length, and `write` fails with `read-only`.
- **`create`**: id must be a valid ULID unused by any note, trash included. Folders of `group` are created. The file name follows `fileNaming` and FORMAT.md §5.3 (sanitizing, collisions with ` (2)`, ` (3)` …, compared after NFC + case folding against the folder's actual entries). Creation uses create-new semantics (fails if the name exists), so it never replaces a file.
- **`write`**: replaces the bytes of the note's file (11.6). Writing the stored bytes is a no-op. Content is never validated. If the text's display title changed, `renameOnTitleChange` is on and `fileNaming` is not `id`, the file is then renamed to the new name (create-new semantics, collision suffix). A failed rename (locked file, name clash race) keeps the old name and does not fail the write; the next write tries again.
- **Text without its id**: after a `write` whose text has no valid id or another id, the note keeps its id for the life of the sidecar process (STORAGE.md: `textId` shows the difference). After a restart the file is classified from its content again: no valid id → foreign (`no-id`/`invalid-id`/`invalid-frontmatter`), another id → that id. Nothing is lost; the app warns while `textId` differs, as it does today.
- **`move`**: renames the file into the target folder (created when missing), keeping its name unless it collides (then suffix). The folder of `group` uses the stored spelling of an existing folder that is the same folder (NFC + case folding).
- **Duplicate ids** (a copied file, a sync conflict copy such as `Note (conflicted copy).md`): one file is the note, the others are foreign with reason `duplicate-id`. The note is the file already mapped in this process; at scan it is the file whose vault-relative path is smallest in UTF-16 code unit order. Duplicates are never rewritten or renamed automatically; the user resolves them through `adoptForeign` with a new id.

### 11.4 Foreign files

Foreign files are `.md` files in note locations that are not notes: no frontmatter, no `id`, an invalid `id`, invalid frontmatter, a duplicate id, a file inside a folder whose name breaks the group rules (`invalid-location`), or larger than `maxNoteBytes` (`too-large`). They are listed by `listForeign`, read by `readForeign`, never written except by `adoptForeign`, never moved, renamed or deleted, and they make their folder non-empty for `deleteGroup` and `trashGroup` (11.5). This is "adopt without rewrite": reading, indexing and displaying never change them (FORMAT.md §4).

### 11.5 Trash, groups, attachments, vault files

- **`trash`**: writes `trash/notes/<ID>/trash.json` (group, file name, `trashedAt`), then renames the file into that folder. A crash between the two leaves a `trash.json` without a note file, which the scan ignores. Attachments stay in `attachments/<ID>/`; revisions stay.
- **`restore`**: renames the file back into its group's folder (re-created when missing; an existing folder that is the same folder is reused), original name unless it collides (suffix); then removes `trash.json` and the empty `trash/notes/<ID>/`.
- **`purge`** (trashed notes only): removes exactly `trash/notes/<ID>/`, `attachments/<ID>/`, `trash/attachments/<ID>/`, `blobs/<ID>.json` and `revisions/<ID>/`. Nothing else in the vault is ever removed by any method, except the sidecar's own temporary files and empty folders as listed below.
- **Groups** are folders below the root, excluding the skipped folders of 11.1. `listGroups` lists every such folder whose path passes the group rules. `createGroup` creates folders one level at a time.
- **`renameGroup`**: one folder rename (create-new semantics for the target; a case-only rename on a case-insensitive file system goes through a temporary name in the same parent). Notes inside get new revs (group is part of the rev); trashed notes keep their old `group` in `trash.json`. Events as the memory backend.
- **`deleteGroup`**: `not-empty` when the folder contains anything at all (notes, foreign files, other files, subfolders). Only an empty folder is removed.
- **`trashGroup`**: trashes the notes one by one (STORAGE.md allows this for folder vaults), then removes folders bottom-up **only when they are empty**. A folder that still holds foreign or other files is kept, is not in the result's `groups`, and gets no `group`/`deleted` event; the result still lists every trashed note. Calling `trashGroup` again finishes an interrupted run.
- **Attachments**: in use at `attachments/<ID>/<name>`; trashed at `trash/attachments/<ID>/<name>`; metadata `blobs/<ID>.json` = `{"v":1,"files":{"<name>":{"type":"image/png","trashedAt":null}}}`. A file present without a metadata entry (copied in by the user) has `type: ""` and is in use. `size` and `modifiedAt` come from the file. `putBlob` writes atomically (11.6) and replaces a trashed copy of the same name (that copy is removed after the new file is in place). Name collisions compare NFC + case folding.
- **Vault files**: `.postapad/<name>` for allowlisted names. Rev = first 16 bytes of SHA-256 over `"postapad-vault-file-rev-1" 0x00 name 0x00 bytes`, in hex. Invalid UTF-8 → `readOnly: "invalid-utf8"`, writes fail `read-only`. `expectedRev: null` uses create-new semantics.

### 11.6 Atomic writes and recovery

Every replacement of a file's bytes (note, attachment, vault file, revision index, `trash.json`, `blobs/*.json`):

1. Write the new bytes to a new file in `.postapad/tmp/` (create-new, random name, `.tmp` extension) and sync it (`File::sync_all`).
2. Re-read the target and compare its SHA-256 with the hash in the cache. If it differs, an external program changed it: reconcile that path first (emit its external event), remove the temporary file, and fail the request with `conflict` and the new `currentRev`. The external bytes are kept.
3. Rename the temporary file over the target (atomic replace on the same volume). On Unix, sync the parent folder.
4. Update the cache (bytes hash, rev, summary), then emit events, then the response.

- If step 3 fails because the target folder is on another volume (a junction is never followed, but a mounted folder may be), use a temporary file named `.<name>.postapad-tmp` in the target folder instead.
- **Windows sharing violations** (another program has the file open without sharing): retry steps 2–3 up to 5 times, 50, 100, 200, 400, 800 ms apart (bounded retry of the same step, not ordering), then fail with `unavailable`/`locked`. Nothing has changed.
- The residual race (another program writing the target between steps 2 and 3, a window of microseconds) is the only case where external bytes can be replaced; it is documented, not hidden. Revisions of the note (if the app saved one) and the external program's own save keep their copies.
- **At open**: files left in `.postapad/tmp/` (a crash between 1 and 3; the write was never acknowledged) are moved to `.postapad/recovered/<epoch ms>/` and reported by `verify`. The app never deletes `recovered/`.
- Never used: copy-then-delete for moves (moves are renames), truncate-then-write, or deleting a file to replace it.

### 11.7 Lock

At start the sidecar creates `.postapad/lock` if missing and takes an exclusive OS lock on it (`std::fs::File::try_lock`, stable in the pinned toolchain). Failure → exit code 4. The lock is released when the process ends, including on a crash, so no stale-lock cleanup is needed. The CLI `verify` command does not take the lock (it never writes).

### 11.8 Watcher and external changes

- An OS watcher (recursive, on the vault root) feeds **paths**, not conclusions, to a debouncer that collects changed paths until 100 ms pass without new ones (coalescing only, never ordering). The batch then enters the writer queue as one reconciliation request.
- **Reconciliation is state-based**: for each path it stats and, when size or time differ from the cache, hashes the file, then compares with the cache and emits the difference as external events (`cause: 0`). Because it compares states, the order in which the OS reports changes does not matter, a missed notification only delays an event until the next scan, and **the sidecar's own writes produce no echo**: the cache already holds their hash when the watcher reports them.
- **The reported paths are never trusted to be complete.** The OS can lose changes without saying so (on Windows a burst that overflows the change buffer produces no event at all). So the debouncer, on its own thread and never on the writer, keeps a rolling stat snapshot (path, size, modification time; no hashing) of exactly what the vault scan sees: `.md` files, folders, trash notes and `labels.json`, without hidden folders such as `.git` and `.obsidian` (the scan's own ignore rule) and the top-level `attachments` folder. At a **fixed deadline** it walks again and compares the walk with the snapshot, ignoring paths named in batches since the snapshot (and their parent and child paths, which the writer reconciles anyway). Any other difference is a change nobody reported and queues one quiet full rescan. Only after that comparison is the snapshot replaced; it is never replaced unchecked. The deadline is 1 s after the first batch since the last comparison (longer when the walk is slow: four times its duration) and at most 30 s after the last comparison otherwise (scaled by the walk duration as before). File events, batches and our own writes never move the deadline later, so a user who keeps typing cannot postpone it. A batch that is a whole-tree overflow skips the comparison, since the writer rescans anyway. The watcher thread also queues one quiet full rescan right after its first snapshot, so a change made between the open scan and that snapshot is covered by the rescan, and anything later by the comparison. Attachments are not walked because the vault keeps no cache of them: every blob request reads the folder and the metadata from disk, so an external add, change or removal shows on the next request (the `blob` events in the table come from our own requests).
- Paths the watcher reports are normalized and confined first (vault-relative, `/`-separated; anything outside the vault, containing `..`, or inside a hidden folder such as `.postapad` or the top-level `attachments` folder is dropped). A reconciliation of listed paths always reads and hashes those files (and the files inside listed folders), so an edit that keeps the size and lands in the same timestamp tick is still seen. A full rescan (overflow, polling, first reconcile after `$hello`) trusts equal size and timestamp: a same-size edit within one timestamp tick that the OS watcher missed is picked up only when the file changes again. The watcher never fires before `$hello`; the first reconciliation after `$hello` is a full one.

- Mapping (all `origin: external` for every client):

| Observed | Event |
| --- | --- |
| New `.md` with a valid unused id | `note`/`created` (and `group`/`created` for new folders first) |
| Bytes of a note changed | `note`/`updated` |
| Note file moved to another folder (same id seen at a new path, old path gone) | `note`/`moved` |
| Note file renamed within its folder | none (rev unchanged; the summary's `path` changes, seen on the next `list`/`read`) |
| Note file gone | `note`/`purged` with `rev: null`. Another program removed it; the app did not. An open editor keeps its unsaved text and offers to save it as a new note. |
| Note file gone and the same id appears elsewhere in the same batch | `note`/`moved` (or `updated` + `moved`) |
| Folder created / removed | `group`/`created` / `group`/`deleted` |
| `labels.json` changed | `vault-file`/`written` |
| Attachment files changed | `blob`/`put`, `trashed`, `restored` as fits |
| Foreign file set or content changed | `foreign`/`changed` |
| Watcher overflow, error, or more than 500 changed paths in one batch | full rescan, then one `reset` |

- Editors that save via "write temp, delete original, rename temp" may be observed mid-way as `purged` then `created` of the same id. Clients must handle `created` for an id they believe purged by reloading it. Both sequences end in the correct state.
- Changes inside `.postapad/` other than `labels.json`, and inside `.postapad/trash` and `revisions`, are not watched as notes; an external change there is picked up by the next full scan (open or `reset`).
- If the watcher cannot start, `status.watcher = "off"` and a polling scan every 5 s replaces it (`degraded`). Polling uses the same reconciliation.

### 11.9 Revisions

- `revisions/<ID>/index.json`: `{"v":1,"next":<seq>,"revisions":[RevisionInfo...],"pruned":[PruneRecord...]}`, revisions newest first, at most 50 pruning records.
- Revision id = the decimal sequence number (`"1"`, `"2"` …), unique per note. Revision text: `<seq>.md`, exact bytes of the stored note.
- `saveRevision`: write `<seq>.md` (atomic), then the new index (atomic). Prune by removing `<seq>.md` files only after the index without them is on disk. A crash leaves at worst a `<seq>.md` the index does not list; it is ignored and its number is never reused (`next` = 1 + max of the index's `next` and every `<seq>.md` present).
- `restoreRevision`: before-restore snapshot, note write, restore snapshot, index, in that order, each atomic; events as STORAGE.md.
- Retention follows STORAGE.md and the shared retention fixtures; pruning only inside `saveRevision`/`restoreRevision` with a policy.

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

Also: a property test of random operation sequences asserting that no file outside the purged note's paths ever disappears, and a fault-injection test (an in-code hook that aborts between the steps of 11.6) asserting that every note file holds its old or its new bytes.

## 13. Fixtures and conformance

### 13.1 `fixtures/sidecar/` (language-neutral; mark `fixtures/sidecar/** -text` in `.gitattributes` so bytes stay exact)

```
fixtures/sidecar/
  frames/valid/<name>.json      {"direction":"to-sidecar"|"from-sidecar","frame":{...}}
  frames/invalid/<name>.ndjson  one raw line that must be rejected
  frames/invalid/<name>.expect.json   {"code":"bad-frame"|"bad-params"|"too-large"|"unknown-method","id":<n>|null}
  sessions/<name>.json          scripted exchange against the real binary (below)
  vaults/<name>/                seed folders copied to a temp dir before a session
```

- Every method's request and every result shape appears in `frames/valid/` at least once (including base64 bytes, Korean text, CRLF text, `null` expectedRev, every error code).
- Rust (`crates/postapad-sidecar` tests) and TypeScript (`packages/sidecar-client` tests) parse every valid frame into their typed form, serialize it back and compare the JSON value with the original; every invalid frame must fail with the expected code.
- **Sessions**: `{"vault":"<seed name>"|null,"steps":[...]}` with steps `{"send":<frame>}`, `{"sendRaw":"<line>"}` (one raw line, for frames that must not parse), `{"expect":<pattern>}`, `{"expectAnyOrder":[<pattern>...]}`, `{"fs":{"write":"<rel path>","text":"..."}|{"remove":"<rel path>"}|{"rename":["<from>","<to>"]}}`. Patterns are frames where the string `"$any"` matches any value, `"$bind:<name>"` captures a value and `"$ref:<name>"` must equal a captured one. Waiting for an `expect` after an `fs` step uses a deadline only to fail the test, never to order steps. Both the Rust binary test and the TypeScript client test run every session.
- Seed vaults cover: Korean file and folder names, NFD names, CRLF and BOM notes, a note without frontmatter, a duplicate id, an invalid-UTF-8 file, a trashed note with `trash.json`, attachments with and without metadata, a leftover `.postapad/tmp` file.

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

## 15. Type sketches

These sketches fix names and shapes. The implementations live in `packages/sidecar-client/src/protocol.ts`, `crates/postapad-sidecar/src/protocol.rs` and `crates/postapad-vault/src/api.rs`.

### 15.1 TypeScript (`packages/sidecar-client/src/protocol.ts`, pure TypeScript)

```ts
import type {
  BlobInfo, CreateManyItem, GroupPath, GroupTrashResult, NoteRecord, NoteSummary, RestoreRevisionResult,
  RetentionPolicy, RevisionHistory, RevisionRecord, SaveRevisionResult, StorageCapabilities, StorageErrorCode,
  StorageEvent, VaultFileName, VaultFileRecord,
} from "@postapad/core/storage";

export const SIDECAR_API = 1;

export type ConnId = number;
export type RequestId = number;

export type ProtocolErrorCode =
  | "bad-frame" | "bad-params" | "too-large" | "unknown-method" | "not-ready" | "cancelled" | "internal";
export type WireErrorCode = StorageErrorCode | ProtocolErrorCode;
export type ErrorDetail =
  | "locked" | "disk-full" | "permission" | "vault-missing" | "name-too-long" | "path-too-long"
  | "note-too-large" | "busy" | "outcome-unknown" | "sidecar-exited" | "io";

export interface WireError {
  readonly code: WireErrorCode;
  readonly message: string;
  readonly currentRev?: string | null;
  readonly detail?: ErrorDetail;
}

/** Storage event on the wire: no `origin`; the client derives it from `cause`. */
export type WireEvent = DistributiveOmit<StorageEvent, "origin"> | { readonly kind: "foreign"; readonly change: "changed" };
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export interface SidecarCapabilities extends StorageCapabilities {
  readonly textSearch: boolean;
  readonly foreignFiles: boolean;
}
export interface SidecarLimits {
  readonly maxFrameBytes: number; readonly maxNoteBytes: number; readonly maxBlobBytes: number;
  readonly maxBatchItems: number; readonly maxReadMany: number; readonly maxInFlightPerConn: number;
}
export interface HelloResult {
  readonly sidecarApi: number;
  readonly version: string;
  readonly vault: { readonly id: string; readonly name: string; readonly readOnly: boolean };
  readonly capabilities: SidecarCapabilities;
  readonly limits: SidecarLimits;
}

export interface ForeignFile {
  readonly path: string;
  readonly reason: "no-frontmatter" | "no-id" | "invalid-id" | "invalid-frontmatter" | "duplicate-id"
    | "invalid-location" | "too-large";
  readonly textId: string | null; readonly size: number; readonly modifiedAt: number;
  readonly title: string | null; readonly rev: string;
}
export interface VerifyReport {
  readonly checked: number;
  readonly problems: readonly { readonly path: string | null; readonly kind: string; readonly message: string }[];
  readonly changedDuringCheck: boolean;
}

/** Method name → [params, result]. The single table both main's validator and the client use. */
export interface Methods {
  list: [{ in?: "notes" | "trash" }, NoteSummary[]];
  read: [{ id: string }, NoteRecord];
  readMany: [{ ids: string[] }, (NoteRecord | null)[]];
  create: [{ text: string; group?: GroupPath }, NoteSummary];
  createMany: [{ items: CreateManyItem[]; chunkSize?: number },
    ({ ok: true; note: NoteSummary } | { ok: false; error: WireError })[]];
  write: [{ id: string; text: string; expectedRev: string }, NoteSummary];
  move: [{ id: string; group: GroupPath; expectedRev?: string }, NoteSummary];
  trash: [{ id: string; expectedRev?: string }, NoteSummary];
  restore: [{ id: string; expectedRev?: string }, NoteSummary];
  purge: [{ id: string; expectedRev?: string }, null];
  listGroups: [Record<string, never>, GroupPath[]];
  createGroup: [{ path: GroupPath }, null];
  renameGroup: [{ from: GroupPath; to: GroupPath }, null];
  deleteGroup: [{ path: GroupPath }, null];
  trashGroup: [{ path: GroupPath }, GroupTrashResult];
  putBlob: [{ noteId: string; name: string; bytes: string; type?: string }, BlobInfo];
  getBlob: [{ noteId: string; name: string }, { bytes: string }];
  listBlobs: [{ noteId: string; includeTrashed?: boolean }, BlobInfo[]];
  trashBlob: [{ noteId: string; name: string }, BlobInfo];
  restoreBlob: [{ noteId: string; name: string }, BlobInfo];
  readVaultFile: [{ name: VaultFileName }, VaultFileRecord];
  writeVaultFile: [{ name: VaultFileName; text: string; expectedRev: string | null }, VaultFileRecord];
  listRevisions: [{ noteId: string }, RevisionHistory];
  readRevision: [{ noteId: string; revisionId: string }, RevisionRecord];
  saveRevision: [{ noteId: string; reason?: "auto" | "manual"; retention?: RetentionPolicy }, SaveRevisionResult];
  restoreRevision: [{ noteId: string; revisionId: string; expectedRev: string; retention?: RetentionPolicy },
    RestoreRevisionResult];
  verify: [Record<string, never>, VerifyReport];
  searchCandidates: [{ text: string }, { ids: string[] | null }];
  listForeign: [Record<string, never>, ForeignFile[]];
  readForeign: [{ path: string }, { path: string; text: string; rev: string; size: number; modifiedAt: number;
    readOnly: "invalid-utf8" | "unsupported-version" | null }];
  adoptForeign: [{ path: string; text: string; expectedRev: string }, NoteSummary];
}
export type MethodName = keyof Methods;
/** Methods a renderer connection may call (main's allowlist). `$` methods are host-only and not in this table. */
export const RENDERER_METHODS: readonly MethodName[] = [/* every key of Methods */];

export interface HostMethods {
  $hello: [{ client: string; accept: { min: number; max: number } }, HelloResult];
  $open: [{ conn: ConnId }, null];
  $close: [{ conn: ConnId }, null];
  $cancel: [{ conn: ConnId; id: RequestId }, null];
  $ping: [Record<string, never>, null];
  $locate: [{ id: string }, { path: string; trashed: boolean }];
  $resolve: [{ path: string }, { id: string | null }];
}

export interface RequestFrame<M extends MethodName | keyof HostMethods = MethodName> {
  readonly id: RequestId; // must be serialized first
  readonly conn: ConnId;
  readonly method: M;
  readonly params: M extends MethodName ? Methods[M][0] : M extends keyof HostMethods ? HostMethods[M][0] : never;
}

export type SidecarFrame =
  | { readonly t: "res"; readonly id: RequestId; readonly conn: ConnId; readonly ok: true; readonly result: unknown }
  | { readonly t: "res"; readonly id: RequestId | null; readonly conn: ConnId | null; readonly ok: false; readonly error: WireError }
  | { readonly t: "evt"; readonly cause: ConnId; readonly event: WireEvent }
  | { readonly t: "progress"; readonly id: RequestId; readonly conn: ConnId; readonly handled: number; readonly total: number }
  | { readonly t: "status"; readonly vault: "ok" | "missing" | "read-only"; readonly watcher: "ok" | "degraded" | "off" };

/** Frames the host itself adds on the renderer channel (never written by the sidecar). */
export type HostFrame = { readonly t: "link"; readonly state: "up" | "down"; readonly epoch: number };

/** Transport the client is given (preload channel in the app, Node stdio in tests). */
export interface RpcTransport {
  /** Sends a request frame; the response arrives through `onFrame`. Never throws for remote errors. */
  send(frame: RequestFrame): void;
  onFrame(listener: (frame: SidecarFrame | HostFrame) => void): () => void;
}

/** Shape validator used by both main and the client tests: returns an error message or null. */
export declare function validateParams(method: string, params: unknown, limits: SidecarLimits): string | null;
export declare function encodeRequest(frame: RequestFrame): string; // id first, newline-terminated
```

### 15.2 Rust (`crates/postapad-sidecar/src/protocol.rs`)

The sketch uses serde derives; a hand-written mapping over `serde_json::Value` is equally valid if derives are not wanted.

```rust
#![forbid(unsafe_code)]

pub const SIDECAR_API: u32 = 1;
pub const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RequestFrame {
    pub id: u64,
    pub conn: u32,
    pub method: String,
    #[serde(default)]
    pub params: serde_json::Value, // decoded per method into the structs below
}

#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct WriteParams { pub id: String, pub text: String, pub expected_rev: String }
// … one params struct per method, same field names as the TypeScript table (camelCase on the wire).

#[derive(Debug, serde::Serialize)]
#[serde(tag = "t", rename_all = "kebab-case")]
pub enum OutFrame {
    Res(ResFrame),
    Evt { cause: u32, event: WireEvent },
    Progress { id: u64, conn: u32, handled: u64, total: u64 },
    Status { vault: VaultState, watcher: WatcherState },
}

#[derive(Debug, serde::Serialize)]
#[serde(untagged)]
pub enum ResFrame {
    Ok { id: u64, conn: u32, ok: True, result: serde_json::Value },
    Err { id: Option<u64>, conn: Option<u32>, ok: False, error: WireError },
}
// `True`/`False`: unit structs serializing as JSON true/false, so `ok` is always present.

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WireError {
    pub code: &'static str, // STORAGE.md codes + protocol codes, kebab-case strings
    pub message: String,    // never note text, names or absolute paths
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_rev: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<&'static str>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum WireEvent {
    Note { change: NoteChange, id: String, rev: Option<String> },
    Group { change: GroupChange, path: String, #[serde(skip_serializing_if = "Option::is_none")] from: Option<String> },
    Blob { change: BlobChange, #[serde(rename = "noteId")] note_id: String, name: String },
    VaultFile { change: VaultFileChange, name: String, rev: String },
    Revision { change: RevisionChange, #[serde(rename = "noteId")] note_id: String, #[serde(rename = "revisionIds")] revision_ids: Vec<String> },
    Reset,
    Foreign { change: ForeignChange },
}
```

### 15.3 Rust vault API (`crates/postapad-vault/src/api.rs`)

```rust
#![forbid(unsafe_code)]

/// Who caused a change: a connection id, or 0 for the watcher and host methods.
pub type Cause = u32;

/// Collects the events of one operation in order; the dispatcher writes them before the response.
pub struct Events { cause: Cause, list: Vec<WireEvent> }

#[derive(Debug, thiserror::Error)]
#[error("{code}")]
pub struct VaultError { pub code: ErrorCode, pub current_rev: Option<Option<Rev>>, pub detail: Option<Detail> }

pub type VResult<T> = Result<T, VaultError>;

/// Called only from the single writer thread (`&mut self`), so every method sees all earlier changes.
pub trait Vault {
    fn info(&self) -> &VaultInfo; // id, name, read_only, capabilities, limits

    fn list(&mut self, scope: ListScope) -> VResult<Vec<NoteSummary>>;
    fn read(&mut self, id: &str) -> VResult<NoteRecord>;
    fn read_many(&mut self, ids: &[String]) -> VResult<Vec<Option<NoteRecord>>>;
    fn create(&mut self, ev: &mut Events, text: &str, group: &str) -> VResult<NoteSummary>;
    /// `progress(handled, total, ev)` is called after each chunk; the dispatcher flushes `ev` then writes a progress frame.
    fn create_many(&mut self, ev: &mut Events, items: &[CreateItem], chunk: usize,
                   progress: &mut dyn FnMut(usize, usize, &mut Events)) -> VResult<Vec<Result<NoteSummary, VaultError>>>;
    fn write(&mut self, ev: &mut Events, id: &str, text: &str, expected: &Rev) -> VResult<NoteSummary>;
    fn move_note(&mut self, ev: &mut Events, id: &str, group: &str, expected: Option<&Rev>) -> VResult<NoteSummary>;
    fn trash(&mut self, ev: &mut Events, id: &str, expected: Option<&Rev>) -> VResult<NoteSummary>;
    fn restore(&mut self, ev: &mut Events, id: &str, expected: Option<&Rev>) -> VResult<NoteSummary>;
    fn purge(&mut self, ev: &mut Events, id: &str, expected: Option<&Rev>) -> VResult<()>;

    fn list_groups(&mut self) -> VResult<Vec<String>>;
    fn create_group(&mut self, ev: &mut Events, path: &str) -> VResult<()>;
    fn rename_group(&mut self, ev: &mut Events, from: &str, to: &str) -> VResult<()>;
    fn delete_group(&mut self, ev: &mut Events, path: &str) -> VResult<()>;
    fn trash_group(&mut self, ev: &mut Events, path: &str) -> VResult<GroupTrashResult>;

    fn put_blob(&mut self, ev: &mut Events, note: &str, name: &str, bytes: &[u8], media_type: &str) -> VResult<BlobInfo>;
    fn get_blob(&mut self, note: &str, name: &str) -> VResult<Vec<u8>>;
    fn list_blobs(&mut self, note: &str, include_trashed: bool) -> VResult<Vec<BlobInfo>>;
    fn trash_blob(&mut self, ev: &mut Events, note: &str, name: &str) -> VResult<BlobInfo>;
    fn restore_blob(&mut self, ev: &mut Events, note: &str, name: &str) -> VResult<BlobInfo>;

    fn read_vault_file(&mut self, name: &str) -> VResult<VaultFileRecord>;
    fn write_vault_file(&mut self, ev: &mut Events, name: &str, text: &str, expected: Option<&Rev>) -> VResult<VaultFileRecord>;

    fn list_revisions(&mut self, note: &str) -> VResult<RevisionHistory>;
    fn read_revision(&mut self, note: &str, revision: &str) -> VResult<RevisionRecord>;
    fn save_revision(&mut self, ev: &mut Events, note: &str, reason: SaveReason, retention: Option<&RetentionPolicy>) -> VResult<SaveRevisionResult>;
    fn restore_revision(&mut self, ev: &mut Events, note: &str, revision: &str, expected: &Rev, retention: Option<&RetentionPolicy>) -> VResult<RestoreRevisionResult>;

    fn list_foreign(&mut self, cancel: &CancelFlag) -> VResult<Vec<ForeignFile>>;
    fn read_foreign(&mut self, path: &str) -> VResult<ForeignRecord>;
    fn adopt_foreign(&mut self, ev: &mut Events, path: &str, text: &str, expected: &Rev) -> VResult<NoteSummary>;
    fn locate(&mut self, id: &str) -> VResult<(String, bool)>;
    fn resolve(&mut self, path: &str) -> VResult<Option<String>>;

    /// Watcher batch: compare these paths (or everything, on overflow) with the cache and emit the differences.
    fn reconcile(&mut self, ev: &mut Events, scope: ReconcileScope) -> VResult<()>;
}

/// Read-only work that runs off the writer thread.
pub trait VaultSnapshot: Send {
    fn verify(&self, cancel: &CancelFlag, progress: &mut dyn FnMut(u64, u64)) -> VResult<VerifyReport>;
    fn search_candidates(&self, text: &str, cancel: &CancelFlag) -> VResult<Option<Vec<String>>>;
}
```

Dependencies this design expects (each reported with name, version and license when added): `serde`/`serde_json` (already used by the CLI), `sha2` (SHA-256; MIT OR Apache-2.0) or a small local SHA-256 checked against the NIST test vectors, `thiserror`, and an OS file-watching crate for 11.8 (or polling only, if no suitable license).
