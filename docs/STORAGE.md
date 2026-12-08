# Postapad storage contract

Status: version 1 (draft until the first persistent backend ships).
Code: `packages/core/src/storage/` (`types.ts` is the normative interface, `conformance.ts` the executable form of this document).

This document defines how a **storage backend** stores Postapad notes. Every backend — in-memory, browser IndexedDB, a folder on disk, a remote server, another device — implements the same contract and passes the same conformance suite. A backend written in another language (for example a native vault engine behind a sidecar or server) is tested by running the TypeScript suite against a thin adapter that talks to it.

The note file format itself is defined in [FORMAT.md](FORMAT.md). Storage never interprets more of it than needed for summaries.

## 1. Principles

1. **Exact text.** The unit of storage is the complete note text (a string of Unicode scalar values; on disk, UTF-8). A backend returns exactly what was written: no re-serializing, no line-ending or Unicode normalization, no BOM added or removed, no frontmatter rewritten, no trailing newline added. Unknown frontmatter keys survive because nothing touches them.
2. **Identity is the note id.** A note is addressed by the ULID in its frontmatter `id`. The id is fixed when the note is created and never changes. File names, titles and folders are not identity.
3. **Nothing is deleted implicitly.** "Delete" means *move to trash*. Only an explicit `purge` of a note that is already in the trash removes data. No method removes a note as a side effect (group delete, rename, attachment write, close, errors).
4. **No lost updates.** Every note has a revision token (`rev`). A write must name the rev it is based on; a mismatch is rejected as a conflict, never silently overwritten.
5. **Capabilities, not assumptions.** Each backend declares what it can do. The app hides features a backend lacks.

## 2. Data model

| Concept | Rule |
| --- | --- |
| Note | `id` (upper-case ULID), exact `text`, `group`, `rev`, `modifiedAt`, `trashedAt`. |
| Group | A folder path relative to the vault root, `/`-separated (`work/meetings`); `""` is the vault root (no group). Groups nest. Empty groups exist. |
| Trash | A note with `trashedAt` set. It keeps its text, group and attachments and is still readable. |
| Attachment | Bytes stored under a note, identified by `(note id, file name)`. |
| Rev | Opaque string. Changes on every change of the note's text, group or trash state. Compare by equality only. |
| Revision | A snapshot of a note's exact text (capability `revisions`): `id` (opaque, unique within the note), `at`, the `noteRev` it was copied from, `size`, `reason` (`auto`, `manual`, `before-restore`, `restore`), `restoredFrom`, and optional `authors`. Local to the device; not part of the note file or of an export. |
| Vault file | A file in the vault's `.postapad/` folder that storage carries for the app (capability `vaultFiles`): exact `text`, `rev`, `modifiedAt`. Only names on an allowlist; today `labels.json` (FORMAT.md §5.4). Not a note. |

A summary (`NoteSummary`) adds facts derived from the stored text by a read-only parse: `frontmatter` state (`none`/`valid`/`invalid`), valid known `metadata`, `textId` (the id written in the text, or `null`), `readOnly` reason, `size` in UTF-8 bytes, and `title`: the frontmatter `title` when it is not blank, else the title derived from the body (FORMAT.md §3.5), or `null` when neither gives one (the app shows its own placeholder). With `title` a note list needs no note text.

## 3. Operations

All operations are asynchronous and fail with a `StorageError` carrying a stable `code` (§5). Ids are accepted in any letter case and returned upper-case.

### Notes

| Operation | Behaviour |
| --- | --- |
| `list({in})` | Summaries of notes outside the trash (`in: "notes"`, default) or in the trash (`in: "trash"`). Order unspecified. |
| `read(id)` | Summary + exact text. Works for trashed notes. |
| `readMany(ids)` | Summary + exact text of several notes at once, one entry per requested id in request order: the record, or `null` for an id with no note. Works for trashed notes. A malformed id fails the whole call (`invalid-input`). For indexing many notes without one `read` per note; a backend reads them from one consistent snapshot where it can. |
| `create(text, {group})` | Stores a new note. The id is read from the text's frontmatter and must be a valid ULID not used by any note, trash included (`invalid-input`, `already-exists`). Missing folders of `group` are created. |
| `createMany(items, {chunkSize?, onChunk?})` | Stores many new notes, one commit per chunk (for import). Each item `{text, group?}` follows the rules of `create`; a text whose id repeats an earlier item of the same call is `already-exists`. Returns one result per item, in order: `{ok: true, note}` or `{ok: false, error}`. A bad item fails alone. If a commit fails (storage full), nothing of that chunk is stored and earlier chunks stay; the chunk is retried item by item, and once storage is full the remaining items fail with `quota-exceeded` untried. A chunk's events are delivered together, after it committed and before the call resolves. Summaries, revs and text of a batch note are exactly those `create` would give, so revisions and every other call work on it. |
| `write(id, text, {expectedRev})` | Replaces the text exactly. `expectedRev` is required. The content is **never** validated: text with missing, invalid or changed frontmatter is stored as given and the note keeps its id (the summary's `textId` shows the difference, so the app can warn). The only rejected text is one that cannot be encoded as UTF-8 (lone surrogates, `invalid-input`). Writing the text that is already stored is a no-op: same rev, no event. |
| `move(id, group, {expectedRev?})` | Changes only the group. |

Why `write` never rejects content: in the plain-text editor the user can type into the frontmatter. While typing, the text may briefly have no valid id or invalid YAML. Refusing such a save would lose keystrokes. Read-only rules from FORMAT.md (newer format version, invalid UTF-8) are enforced by the app when it opens a note, using `summary.readOnly`.

### Trash

| Operation | Behaviour |
| --- | --- |
| `trash(id, {expectedRev?})` | Moves a note to the trash. A trashed note cannot be written, moved or trashed again (`trashed`). |
| `restore(id, {expectedRev?})` | Takes a note out of the trash into its group. If that group was deleted or renamed meanwhile, it is created again (an existing folder that differs only in case or normalization is reused). Restore never fails because of the group. |
| `purge(id, {expectedRev?})` | Permanently removes a trashed note and its attachments. On a note outside the trash: `not-trashed`, nothing changes. Only called for an explicit user action. |

There is no automatic emptying of the trash.

### Groups

| Operation | Behaviour |
| --- | --- |
| `listGroups()` | Every group, including empty ones and every ancestor, sorted by UTF-16 code units. |
| `createGroup(path)` | Creates the group and missing ancestors. Existing: no-op. |
| `renameGroup(from, to)` | Moves the group with its subgroups and the notes in them (outside the trash). Trashed notes keep their old group (restore re-creates it). Fails on a missing source (`not-found`), an existing target (`already-exists`; a case-only rename of the same group is allowed) or a target inside the source (`invalid-input`). |
| `deleteGroup(path)` | Removes an empty group. A group with subgroups or with notes outside the trash: `not-empty`. Never removes notes. |
| `trashGroup(path)` | Deletes a group with its contents the safe way (below). Returns `{ trashedAt, notes, groups }`. |

Moving a group is a rename: `renameGroup("a/b", "b")` moves `a/b` to the root, `renameGroup("b", "x/b")` moves it under `x` (missing ancestors of the target are created; the old parent stays, possibly empty). Notes moved by a rename get a new rev and a `moved` event; their text is unchanged.

`trashGroup(path)`:

- Every note outside the trash whose group is `path` or inside it goes to the trash, all with the same `trashedAt`. Each keeps its text, attachments and its `group` field, so `restore` puts it back into its folder, re-creating the folder (a whole group comes back by restoring every trashed note inside the group's path with that `trashedAt`). Notes already in the trash are left as they were.
- Then the group and all its subgroups are removed, including empty ones (an empty folder holds no data; it is not restored).
- `path` must be the stored spelling, as for `deleteGroup` (`not-found` otherwise); the vault root `""` and invalid paths: `invalid-input`. Nothing changes on an error.
- Events: one `note`/`trashed` per trashed note, then one `group`/`deleted` per removed group in the order of `groups` (descending UTF-16 code unit order, so a subgroup comes before its parent).
- All or nothing where the backend can do it (one transaction in browser storage). A backend that cannot (a folder vault) trashes note by note and removes the folders last; after a failure every note is either in place or in the trash, never lost, and calling `trashGroup` again finishes the job.
- The result: `trashedAt` (`null` when no note was trashed), `notes` (summaries of the notes this call trashed), `groups` (the removed groups, in event order).

Group path rules (checked by every backend, so a vault moves between platforms):

- Each segment is non-empty, does not start with `.`, has no leading or trailing whitespace, does not end with `.`, contains none of `< > : " / \ | ? *` or control characters, is at most 255 UTF-8 bytes, and is not a Windows device name (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`, compared on the part before the first `.`, any case).
- A root segment named `attachments` (any case) is reserved (FORMAT.md §5.1). Deeper `attachments` folders are allowed.
- Two group paths are **the same folder** when they are equal after NFC normalization and case folding. Creating a second spelling of an existing folder fails with `already-exists`; the stored spelling is the first one.

### Attachments (capability `blobs`)

| Operation | Behaviour |
| --- | --- |
| `putBlob(noteId, name, bytes, {type})` | Stores a copy of the bytes; replaces an attachment with the same name. A name that differs from an existing one only in case or normalization: `already-exists`. The note must exist (`not-found`) and not be in the trash (`trashed`). |
| `getBlob(noteId, name)` | A copy of the bytes. Works for trashed notes. |
| `listBlobs(noteId, {includeTrashed?})` | `name`, `size`, `type`, `modifiedAt`, `trashedAt` (`null` for a file in use), sorted by name. Trashed attachments are listed only with `includeTrashed`. |
| `listAllBlobs({includeTrashed?})` | Optional bulk `listBlobs`: the rows of `listBlobs` for every note (notes in the trash too) in one call, each with its `noteId`, sorted by note id then name. Notes without attachments do not appear. A backend or older shell without it leaves the method out (or rejects `unsupported`); callers fall back to `listBlobs` per note. |
| `trashBlob(noteId, name)` / `restoreBlob(noteId, name)` | Moves one attachment to the trash, or brings it back. The bytes are kept and `getBlob` still reads them; `putBlob` of the same name replaces a trashed one and puts it in use. The note must exist (`not-found`); it may be in the trash; no such attachment: `not-found`; already in that state: no change, no event. Emits a `blob` event (`trashed` / `restored`). |

Names follow the segment rules above. Attachment bytes are removed only by `purge` of their note; `trashBlob` only hides one attachment (it still counts as stored and is still referenced by the orphan sweep).

Without the capability, all calls above fail with `unsupported`.

### Vault files (capability `vaultFiles`)

Postapad keeps some vault-level data next to the notes, in `.postapad/` (FORMAT.md §5.1). Storage carries these files as exact text, with the same rules as note text, but they are not notes: they are never listed, trashed, moved or counted as notes, and they have no group.

| Operation | Behaviour |
| --- | --- |
| `readVaultFile(name)` | `name`, exact `text`, `rev`, `size` (UTF-8 bytes), `modifiedAt`, `readOnly`. A file that does not exist: `not-found`. |
| `writeVaultFile(name, text, {expectedRev})` | Creates or replaces the file with exactly `text`. `expectedRev` is required: the rev last read, or `null` for "must not exist yet". A different stored state fails with `conflict` (`currentRev` is the stored rev, or `null` when there is no file). The content is never validated (an invalid JSON file is stored as given); only text that cannot be encoded as UTF-8 is rejected (`invalid-input`). Writing the stored text is a no-op: same rev, no event. |

| `listVaultFiles(dir)` | Every vault file directly in the folder `dir`, as `VaultFileRecord`s with exact text. A missing folder: an empty list. `dir` is `skills` (the live skill files, sorted by name) or `skills-removed` (the skill files `trashVaultFile` moved aside, newest first; `modifiedAt` is when a file was moved, `name` stays `skills/<id>.md`, so a name can appear more than once; read-only records: to restore one, write its text as a skill file). Any other `dir`: `invalid-input`. A backend from before `skills-removed` existed (an older desktop engine) rejects it with `invalid-input`; callers treat that as an empty list. |
| `trashVaultFile(name, {expectedRev})` | Moves a folder vault file (`skills/<id>.md`, not `labels.json`) to the vault's trash: it is no longer listed or readable, its bytes are kept (a folder vault: `.postapad/removed/<time>/<id>.md`). Wrong rev: `conflict`; missing: `not-found`. Emits one `vault-file` event with change `written` and the removed file's rev. |

- `name` is relative to `.postapad/` and must be on the allowlist, compared exactly: `labels.json`, or `skills/<id>.md` with `<id>` = `[a-z0-9][a-z0-9-]{0,39}` (one edited AI skill file, FORMAT.md section 5.5); not `Labels.json`, not `.postapad/labels.json`). Anything else: `invalid-input`. The list grows with the app; a backend maps each name to its own place (a folder vault: the file `.postapad/<name>`).
- There is no delete; `trashVaultFile` only moves a skill file aside. Writing `skills/<id>.md` creates the folder `.postapad/skills/`.
- A folder vault that finds bytes that are not UTF-8 returns `readOnly: "invalid-utf8"` (with a lossy `text`) and fails `writeVaultFile` with `read-only`.
- Without the capability both calls fail with `unsupported`.

### Revisions (capability `revisions`)

A local revision history of each note. Snapshots are exact copies of the **stored** text (never unsaved editor text), so a revision is byte-exact like the note.

| Operation | Behaviour |
| --- | --- |
| `listRevisions(noteId)` | `{ revisions, pruned }`: the note's revisions, newest first, and its pruning records (`at`, `count`, `size`; newest first, at most 50). Works for trashed notes. No note: `not-found`. |
| `readRevision(noteId, revisionId)` | The revision with its exact `text`. Unknown revision: `not-found`; an empty or overlong id: `invalid-input`. |
| `saveRevision(noteId, {reason?, retention?, authors?})` | Copies the stored text as a new revision (`reason` `auto`, the default, `manual`, or `before-ai`: the text just before an AI result was accepted into the note; any other reason: `invalid-input`). A desktop engine from before `before-ai` rejects it; the sidecar client then saves `manual` instead (SIDECAR.md section 7.1). If the newest revision already has exactly this text nothing changes: the call returns it with `created: false` and emits nothing. A trashed note: `trashed`. With `retention`, prunes in the same step (below). Events: `revision`/`saved`, then `revision`/`pruned` when something was removed. |
| `restoreRevision(noteId, revisionId, {expectedRev, retention?, authors?})` | Makes a revision's text the note's text without overwriting history. In one step: the replaced text becomes a `before-restore` revision (unless the newest revision already holds it, which is then reported as `before`), the note gets the revision's text exactly (new rev), and that text becomes a new `restore` revision with `restoredFrom`. `expectedRev` is required (`conflict` on a mismatch); a trashed note: `trashed`; unknown revision: `not-found`. If the note already has the revision's text nothing changes (`changed: false`, no events). Events: `revision`/`saved` (before-restore), `note`/`updated`, `revision`/`saved` (restore), then `revision`/`pruned`. |

- **Retention** (`RetentionPolicy`, default `DEFAULT_RETENTION`): every revision younger than `keepAllDays` (7) is kept; between that and `dailyDays` (90) the newest `auto` revision of each UTC day; older ones the newest `auto` revision of each 7-day period counted from the epoch. Thinning runs again on every save or restore that passes a policy, over all of the note's revisions. Buckets are absolute (UTC days and 7-day periods counted from the epoch), so a newer revision never joins an older bucket and the revision kept for a bucket stays its keeper; the cap below can still remove any kept revision. `manual`, `before-restore` and `restore` revisions are not thinned. Then at most `cap` (200) revisions per note remain: the oldest `auto` ones go first, other ones only after the last `auto` one. The newest revision and the revisions the call itself made are never removed. The planner is `planRetention` in `@postapad/core`; every backend uses it.
- **Pruning is never silent.** A backend prunes only inside `saveRevision`/`restoreRevision` when the caller passes `retention`; the result lists every removed revision, a `pruned` event is emitted, and a pruning record is kept in the note's history. There is no other way revisions disappear, except `purge` of the note.
- **Lifecycle.** Revisions follow their note: `trash` and `restore` keep them, `purge` removes them with the note. They are never listed, exported or counted as notes.
- **Storage full.** A failing snapshot or restore (`quota-exceeded`) changes nothing: the note, its text and every revision stay as they were. Nothing is pruned to make room.
- Revision ids come from the same counter as note revs. Without the capability all four calls fail with `unsupported`.
- **Authors.** `RevisionInfo.authors` says who the text's changes since the previous revision came from: a list of `RevisionAuthor` `{kind, deviceId, name}`, with `kind` `device` (a Postapad device: this one or a session peer), `external` (an edit made outside Postapad, a rebase) or `server` (a Postapad server on its own); `deviceId` is the device's identity or `null` (`external`, or a device without an identity yet); `name` is the display name at save time, a snapshot that is never updated (may be empty). The writer of the revision gives them (`authors` of `saveRevision`, and of `restoreRevision`, which puts them on both revisions it creates); the backend stores them as given, in order, and never adds, merges or dedupes. An absent or empty list records nothing, and the field is then absent on read: absent means unknown, which is also what every revision written before the field existed reads as (no migration). Authors are not added to an existing revision when `saveRevision` finds the text unchanged. Limits (`checkRevisionAuthors`; else `invalid-input` before anything is saved): at most 64 authors, each exactly the three fields, `deviceId` `null` or 1 to 128 UTF-8 bytes, `name` at most 256 UTF-8 bytes. Authors are never written into the note file (FORMAT.md is unchanged). Who is recorded: inside a co-editing session the hub records the identities whose updates the revision contains, plus `external` after a rebase; outside sessions the app records this device once it has a device identity, and nothing before that.

### Events

`watch(listener)` returns an unsubscribe function. Events:

| `kind` | Fields |
| --- | --- |
| `note` | `change` (`created`, `updated`, `moved`, `trashed`, `restored`, `purged`), `id`, `rev` (`null` after `purged`) |
| `group` | `change` (`created`, `deleted`, `renamed`), `path`, `from` (for `renamed`) |
| `blob` | `change` (`put`), `noteId`, `name` |
| `vault-file` | `change` (`written`), `name`, `rev` |
| `revision` | `change` (`saved`, `pruned`), `noteId`, `revisionIds` |
| `reset` | Something changed outside the app in a way the backend cannot describe; re-list everything. |

`trashGroup` has no event of its own: it emits the `note` and `group` events of what it did.

Every event has `origin`: `local` for changes made through this backend instance, `external` for anything else (another tab, another app editing the folder, sync).

- Events of a local mutation are delivered **before** the mutation's promise resolves, in mutation order. Creating a note in a new group emits the `group` events first.
- Failed and no-op mutations emit nothing.
- A listener that throws does not affect the mutation or other listeners.
- External events are delivered when the backend learns of the change; timing is backend-specific.

### Lifecycle

`close()` releases resources and listeners; it is idempotent. Later calls fail with `unavailable`.

## 4. Optimistic concurrency

- `write` requires `expectedRev`; `move`, `trash`, `restore` and `purge` check it when given.
- A mismatch fails with `conflict` and the error's `currentRev` holds the stored rev. Nothing changes.
- Of several concurrent writes based on the same rev, exactly one succeeds.
- Revs are opaque. A backend may use a counter, a hash, or file metadata, as long as every change produces a rev that differs from the previous one of that note, and reopening the storage does not change revs of unchanged notes. A rev may repeat when a note returns to an earlier state (a state-derived rev does); equal revs of a note always mean equal text, group and trash state.

## 5. Errors

`StorageError.code` is one of:

| Code | Meaning |
| --- | --- |
| `not-found` | No such note, group or attachment. |
| `already-exists` | Id, group or attachment name already used. |
| `conflict` | `expectedRev` differs; see `currentRev`. |
| `trashed` | The note is in the trash. |
| `not-trashed` | `restore`/`purge` of a note outside the trash. |
| `invalid-input` | Malformed id, path, name or text (including `create` without a valid id). |
| `not-empty` | `deleteGroup` on a non-empty group. |
| `read-only` | The stored bytes may not be rewritten (for example a file that is not valid UTF-8 in a folder vault). |
| `unsupported` | The backend lacks the capability. |
| `quota-exceeded` | Storage is full. |
| `unavailable` | Closed, or the storage cannot be reached. |

Implementations in other languages use the same code strings.

## 6. Capabilities

| Flag | Meaning |
| --- | --- |
| `kind` | Backend kind, for diagnostics (`memory`, `idb`, ...). |
| `persistent` | Data survives a reload or restart. |
| `folders` | Groups are real folders on a file system the user can see. |
| `fileNames` | Notes have real file names; summaries carry `path`. |
| `blobs` | Attachments are supported. |
| `externalChanges` | Changes made outside this instance are reported as `external` events. |
| `vaultFiles` | `readVaultFile` / `writeVaultFile` are supported. |
| `revisions` | `listRevisions` / `readRevision` / `saveRevision` / `restoreRevision` are supported. |
| `ledger` (optional flag) | The tamper-evident history ledger (`ledgerStatus` / `setLedgerEnabled` / `readLedger`, optional methods; [LEDGER.md](LEDGER.md)). Needs `revisions`. While it is on, revision changes, retention pruning and `purge` append their lines in the same step. |

New flags may be added; a missing flag means "not supported". Planned directions: full-text search inside the backend, presence/locks for shared vaults, notes without an id addressed by path (files from other apps in a folder vault, FORMAT.md §4).

## 7. Backend notes

- **Text encoding.** A backend that stores bytes writes UTF-8 without adding a BOM (a BOM in the text is a U+FEFF character and is stored as such). When it reads a file that is not valid UTF-8, it reports `readOnly: "invalid-utf8"` and fails `write` to that note with `read-only` so the original bytes are never replaced.
- **Folder vaults.** The group of a note is its folder (FORMAT.md §5.2); the file name follows the vault's naming setting and is not identity. Trash location is backend-defined but must be restorable through `restore`.
- **Folder vault on disk and the desktop sidecar.** The desktop folder vault is described in 7.0–7.9 below; the call protocol between the app and the sidecar is [SIDECAR.md](SIDECAR.md), and its TypeScript client is `packages/sidecar-client`.
- **Browser storage.** All origin-shared names (databases, keys, channels, locks) start with `postapad`. The group is stored as a field of the note's summary. Vault files are rows of the database's `meta` store under `vault:<name>`; their revs come from the same counter as note revs.
- **Write ordering in the browser.** Every change runs in one IndexedDB transaction that commits all of it or nothing. A change first reads what it needs (awaiting those reads), then hands all its writes to the transaction in one synchronous step at the end, with nothing awaited between two writes; a change never reads a store after deciding to write to it. WebKit can deliver the continuation of an awaited request after the request's event (seen while `window.open` runs), so a transaction with nothing pending would end between two steps. The backend therefore keeps one cheap request pending while a call runs, re-issued from its own event; a step that comes while the transaction is not active waits for that event and is issued there, so a call never finds its transaction ended and never depends on when its continuations run. (Should a transaction still end before anything was written, the call runs once more in a fresh one.) The browser conformance run checks this: no write is issued after its transaction yielded, and every storage call, with the continuation of any one of its reads delayed, ends with the same results, events and state in a single transaction.
- **Profiles in the browser.** A profile is one vault on the device. The default profile keeps every name listed here unchanged (database `postapad-notes`, keys `postapad:*`, lock `postapad:vault`). Any other profile `<ID>` (an upper-case ULID) uses the database `postapad-p-<ID>-notes` (its OPFS folder has the same name), and `postapad:p:<ID>:` before the key, lock and channel names (`vault`, `windows`, `note-<note id>`, `pending:<note id>`, `window:<note id>`, `board:layout`, `group-expanded`, `settings` and so on); note windows are named `postapad-note-<ID>-<note id>`. Each database announces changes on its own channel, `postapad:storage:<database name>`. The registry of profiles is the key `postapad:profiles` (written under the Web Lock `postapad:profiles`); a lost registry is rebuilt from the databases that exist. Which profile a page uses: the `profile` address parameter, then the tab's remembered choice, then the registry's last profile. The names come from one core function; apps/web has a test that fails on any other `postapad` store-name literal.
- **Revisions in the browser (IndexedDB schema version 3).** Revision rows (`noteId`, `seq`, `at`, `noteRev`, `size`, `reason`, `restoredFrom`, and `authors` only when there are any; the id is `String(seq)`) are in `revisions` and their texts in `revisionTexts`, both keyed by `[note id, seq]`, so listing a history reads no text. A note's pruning records are the `meta` row `revlog:<note id>`. A snapshot, a restore with its note write, and pruning each run in one transaction with the note's rows. Version 3 only adds these two stores; opening a version 2 database adds them in the version-change transaction.
- **History ledger in the browser (IndexedDB schema version 4).** The store `ledger` holds one row per line (`seq` as key, the line without LF); the `meta` row `ledger` holds this device's ledger id and whether appending is on. A revision change stages its lines in the transaction that stores it, so both commit or neither does. Turning the ledger on (genesis and backfill, or catching up) is one transaction over the revisions and the ledger. Version 4 only adds `ledger`.
- **Browser storage layout (IndexedDB schema version 2).** A note's exact text is one row of `texts`; its summary sits in a row of `summaries` that holds every summary of the notes outside (`n…`) or inside (`t…`) the trash whose id ends in the same character. Both are written in the same transaction. `list` therefore never reads a note text, and reads at most 32 rows per trash state however large the vault is (each row read has a fixed cost, so per-note summary rows were the slow part of listing; in exchange a write rewrites one bucket, about 1/32 of the summaries). Version 1 kept summary and text in one `notes` row per note; opening a version 1 database upgrades it in the version-change transaction (texts to `texts`, summaries with their new `title` into buckets, then `notes` is dropped). The upgrade is all or nothing and keeps every text, rev, time, group, trash state, attachment and vault file. A tab still running an older app version is closed by the upgrade (`onversionchange`) and asked to reload. A failed upgrade (e.g. storage full) leaves version 1 as it was; the app then runs on volatile storage and does not recover pending text into it. An app version that finds a newer schema version than it knows (a stale cached build) leaves the database alone, stays read-only and asks for a reload.
- **Attachment files in the browser.** Where the origin-private file system (OPFS) works, attachment bytes are files in `<database name>/<note id>/` with backend-chosen names, and the `blobs` row names its file; elsewhere the bytes are in the row. The file is written before its row is committed, so a crash can leave a file no row refers to. Once a day, after recovery, the tab that may write moves such files to `<database name>/postapad-trash/` when all of these hold: the name has the generated shape, the note exists (in or out of the trash), no row refers to the file (rows are read after the files are listed) and the file is more than 24 hours old (a missing or future date counts as new). A quarantined file that a row refers to again is moved back, by the sweep or by the next read of the attachment; one that stays unreferenced is deleted 7 days after it was quarantined. Files in the folder of a note the database does not have are never touched (after a database reset they would be the only copy). The sweep never runs on volatile or read-only storage.

### 7.0 Folder vault (desktop)

The desktop app keeps a vault as a real folder of `.md` files, owned by one Rust process (`postapad sidecar`, crates `postapad-vault` and `postapad-sidecar`). How calls reach it is in [SIDECAR.md](SIDECAR.md); this section is what it does on disk. In short:

- **Notes are plain `.md` files** at any depth below the vault folder; a note's group is its folder. A file is a note when its frontmatter has a valid `id` (FORMAT.md §3, §4). Other `.md` files are shown as foreign files and never changed unless the user adopts them (7.4).
- **`.postapad/`** holds the vault's own data: `vault.json` (identity and naming settings), `labels.json` (a vault file), the trash, attachment metadata, revisions, the lock and temporary files (7.1). Attachments in use are in `attachments/<NOTE-ID>/`.
- **Rename rules**: the file name follows the vault's naming setting (FORMAT.md §5.3, `title` by default) and is not identity. A write whose title changed renames the file (unless `renameOnTitleChange` is off or the naming is `id`); a failed rename keeps the old name and never fails the write. Moves are renames into the target folder. Name collisions get ` (2)`, ` (3)` …, compared after NFC and case folding. Nothing is ever replaced: creation and renames use no-replace semantics (7.3, 7.5).
- **Rev = content hash** of the file bytes together with the group and the trash state (7.3), so it is the same across processes and restarts and changes with every edit, wherever it came from.
- **External edits** (another editor, a sync client, git) are found by the watcher and reported as `external` events; the sidecar's own writes cause no echo. A write based on a rev that an external edit made stale fails with `conflict`, and the external bytes are kept (7.6, 7.8).
- **Never deleted**: only `purge` of a trashed note removes files, and only that note's files (7.5). Leftovers of interrupted writes go to `.postapad/recovered/`.

### 7.1 Layout

```
<vault>/
  Shopping ideas.md                    notes: .md files at any depth (extension compared case-insensitively)
  work/meetings/2026-12-05 Standup.md  group = folder path ("work/meetings")
  attachments/<NOTE-ID>/<name>         attachments in use (FORMAT.md §5.1)
  .postapad/
    vault.json                         vault identity and settings (7.2)
    labels.json                        vault file (allowlist, section 3 "Vault files")
    lock                               empty; held with an OS file lock while a sidecar runs (7.7)
    tmp/                               temporary files of atomic writes (7.6)
    blobs/<NOTE-ID>.json               attachment metadata: media type, trash state (7.5)
    trash/notes/<NOTE-ID>/<file name>  a trashed note's file, original name kept
    trash/notes/<NOTE-ID>/trash.json   {"v":1,"group":"work","fileName":"Shopping ideas.md","trashedAt":1764900000000}
    trash/attachments/<NOTE-ID>/<name> trashed attachments
    revisions/<NOTE-ID>/index.json     revision list and pruning records (7.9)
    revisions/<NOTE-ID>/<seq>.md       revision texts
    recovered/<time>/                  leftovers found at open (7.6) and trashed attachment copies that a new
                                       putBlob of the same name replaced (7.5); never deleted by the app
```

- Scanning skips `.postapad/`, `attachments/` at the root, every folder whose name starts with `.`, and every symbolic link or junction ([SIDECAR.md](SIDECAR.md) section 12). Files that are not `.md` are ignored and never modified.
- Everything under `.postapad/` except `labels.json` and `vault.json` is created on demand. `.postapad/` is not a group. Nothing derived (no index, no cache, no device state) is written inside the vault.
- A trashed note's `NoteSummary.path` is its file in the trash (`.postapad/trash/notes/<ID>/<file name>`); its `group` is the group it will be restored into.
- **Scan index** (outside the vault): a cache only, and device-local state, so it is never stored in the vault folder (a cloud client or git would carry it to other devices, and its timestamps are what this device observed). The sidecar keeps it at `<cache dir>/scan-index-<24 hex of SHA-256 of the canonical vault path>.json`. The cache dir is `--cache-dir <absolute dir>` or, by default, `%LOCALAPPDATA%\Postapad\scan-index` (Windows), `~/Library/Caches/Postapad/scan-index` (macOS), `$XDG_CACHE_HOME` or `~/.cache` + `/Postapad/scan-index` (other); with no usable cache dir there is no index. A library user that passes no cache dir gets none. A `.postapad/scan-index.json` left by an earlier version is deleted at open. Line 1 is a JSON header `{"version":1,"facts":"<parser version>","writtenAt":<ms>,"count":n,"check":"<fnv1a-64 hex of the body>"}`; the rest is a JSON array with one object per live note (`group`, `name`, `id`, `size`, `mtime`, `seen`, `hash`, `rev`, and the parsed list fields). Notes in the trash, foreign files and duplicates are not stored. At open the sidecar stats every `.md` file and reuses an entry whose relative path, size and modification time all match; every other file is read and hashed as in a scan without an index. `seen` is the file-system clock at the moment just before the file was read, taken as the modification time of a probe file written and removed in `.postapad` (so a network share whose server clock differs from ours cannot fool it). Only a writable vault that keeps an index probes: a read-only vault or one opened without a cache dir writes nothing for it, and a `clock.*.tmp` left by a crash is deleted at open. An entry whose `mtime` is within 2 s of its `seen` (or later) is never persisted or reused, because the timestamp may not have ticked between two edits; notes saved through the sidecar are therefore re-read at the next open. A missing file, a different `version`, a different `facts` value (`parser-<PARSER_VERSION>`, the `postapad-core` parser version, bumped with every parser change, so a changed parser never trusts older facts), a bad `check`, a wrong `count`, a file over 64 MiB, or any entry that does not parse (including an `id` that is not an uppercase ULID) discards the whole index, with the same result as no index. It is written on a background thread to `<name>.<token>.tmp` in the cache dir and renamed over the index, after open and after a reconciliation that changed the notes (at most once every 3 s); a failed write is ignored, leftover `.tmp` files are deleted at open, and closing the vault waits for a pending write. Nothing of it ever reaches `.postapad/tmp` or `recovered/`. Trust has one limit: an external edit that keeps both size and modification time (and is older than 2 s at the read) is invisible to an unforced scan until the file changes again. It is still never lost or blocking: every write, move and trash re-reads the note's own file, and a mismatch with the cache re-reads that file and answers `conflict` once; the retry with the new revision succeeds. The Windows file id is not stored.
- Device-local state (window layout, board positions, recent vaults) is not stored in the vault; it stays in the app's own storage.

### 7.2 `vault.json`

```json
{"postapadVault": 1, "id": "01JFD3Q8ZK7W2N5V9XGMRT4B6C", "fileNaming": "title", "renameOnTitleChange": true}
```

- Created at open when missing (the only write the sidecar does at open, besides moving leftovers, 7.6). If the folder is not writable the vault opens read-only and `vault.id` is a fresh random ULID for this process only: the host must not key long-lived state on it (`readOnly: true` tells it so).
- `postapadVault` greater than 1: the vault opens read-only (a newer app made it).
- `fileNaming` is one of FORMAT.md §5.3 (`title`, `title-id`, `date-title`, `id`); unknown or missing values mean `title`. Unknown keys are kept: the sidecar rewrites this file only through an exact-text read-modify-write that preserves other keys (it does not rewrite it in this version at all).
- A copied vault folder has the same `id` as its original. The id is a hint for device-local state, never a lock or a storage key on disk.

### 7.3 Notes and revs

- **Identity**: at scan, a file is a note when it has valid frontmatter with a valid `id` (FORMAT.md §3, §4) and is not too large (`maxNoteBytes`). The sidecar keeps an in-memory map id → file.
- **Rev** = 32 lowercase hex characters: the first 16 bytes of SHA-256 over
  `"postapad-note-rev-1" 0x00 group 0x00 state 0x00 file-bytes`,
  where `group` is the stored spelling (UTF-8) and `state` is `live` or `trash:<trashedAt>`. A rev therefore changes on every change of text, group or trash state, survives restarts, and is the same on every machine for the same state. Two equal revs of a note mean the same bytes, group and trash state, so a write based on such a rev can never overwrite a change it did not see.
  - The rev is a content hash, not a counter: it is computed from what is on disk, so another process, a restart or an external edit can never make two different states share a rev, and a restore that returns a note to an earlier state gets that state's rev again (section 4 allows this).
- **`modifiedAt`** = the file's modification time in ms. `move` and `restore` set it to the current time (best effort; a locked file keeps its time).
- **Summary fields** (`title`, `frontmatter`, `metadata`, `textId`, `readOnly`, `size`) come from `postapad-core` and must equal the TypeScript summary for the same text (the `fixtures/format/` corpus already guards the parser; the sidecar client conformance run guards the summary).
- **Text encoding**: bytes are returned exactly. Invalid UTF-8: `text` is the lossy decoding, `readOnly: "invalid-utf8"`, `size` is the byte length, and `write` fails with `read-only`.
- **`create`**: id must be a valid ULID unused by any note, trash included. Folders of `group` are created. The file name follows `fileNaming` and FORMAT.md §5.3 (sanitizing, collisions with ` (2)`, ` (3)` …, compared after NFC + case folding against the folder's actual entries). Creation uses create-new semantics (fails if the name exists), so it never replaces a file.
- **`write`**: replaces the bytes of the note's file (7.6). Writing the stored bytes is a no-op. Content is never validated. If the text's display title changed, `renameOnTitleChange` is on and `fileNaming` is not `id`, the file is then renamed to the new name (create-new semantics, collision suffix). A failed rename (locked file, name clash race) keeps the old name and does not fail the write; the next write tries again.
- **Text without its id**: after a `write` whose text has no valid id or another id, the note keeps its id for the life of the sidecar process (section 2: `textId` shows the difference). After a restart the file is classified from its content again: no valid id → foreign (`no-id`/`invalid-id`/`invalid-frontmatter`), another id → that id. Nothing is lost; the app warns while `textId` differs, as it does today.
- **`move`**: renames the file into the target folder (created when missing), keeping its name unless it collides (then suffix). The folder of `group` uses the stored spelling of an existing folder that is the same folder (NFC + case folding).
- **Duplicate ids** (a copied file, a sync conflict copy such as `Note (conflicted copy).md`): one file is the note, the others are foreign with reason `duplicate-id`. The note is the file already mapped in this process; at scan it is the file whose vault-relative path is smallest in UTF-16 code unit order. Duplicates are never rewritten or renamed automatically; the user resolves them through `adoptForeign` with a new id.

### 7.4 Foreign files

Foreign files are `.md` files in note locations that are not notes: no frontmatter, no `id`, an invalid `id`, invalid frontmatter, a duplicate id, a file inside a folder whose name breaks the group rules (`invalid-location`), or larger than `maxNoteBytes` (`too-large`). They are listed by `listForeign`, read by `readForeign`, never written except by `adoptForeign`, never moved, renamed or deleted, and they make their folder non-empty for `deleteGroup` and `trashGroup` (7.5). This is "adopt without rewrite": reading, indexing and displaying never change them (FORMAT.md §4).

### 7.5 Trash, groups, attachments, vault files

- **`trash`**: writes `trash/notes/<ID>/trash.json` (group, file name, `trashedAt`), then renames the file into that folder. A crash between the two leaves a `trash.json` without a note file, which the scan ignores. Attachments stay in `attachments/<ID>/`; revisions stay.
- **`restore`**: renames the file back into its group's folder (re-created when missing; an existing folder that is the same folder is reused), original name unless it collides (suffix); then removes `trash.json` and the empty `trash/notes/<ID>/`.
- **`purge`** (trashed notes only): removes exactly `trash/notes/<ID>/`, `attachments/<ID>/`, `trash/attachments/<ID>/`, `blobs/<ID>.json` and `revisions/<ID>/`. Nothing else in the vault is ever removed by any method, except the sidecar's own temporary files and empty folders as listed below.
- **Groups** are folders below the root, excluding the skipped folders of 7.1. `listGroups` lists every such folder whose path passes the group rules. `createGroup` creates folders one level at a time.
- **`renameGroup`**: one folder rename (create-new semantics for the target; a case-only rename on a case-insensitive file system goes through a temporary name in the same parent). Notes inside get new revs (group is part of the rev); trashed notes keep their old `group` in `trash.json`. Events as the memory backend.
- **`deleteGroup`**: `not-empty` when the folder contains anything at all (notes, foreign files, other files, subfolders). Only an empty folder is removed.
- **`trashGroup`**: trashes the notes one by one (section 3 allows this for folder vaults), then removes folders bottom-up **only when they are empty**. A folder that still holds foreign or other files is kept, is not in the result's `groups`, and gets no `group`/`deleted` event; the result still lists every trashed note. Calling `trashGroup` again finishes an interrupted run.
- **Attachments**: in use at `attachments/<ID>/<name>`; trashed at `trash/attachments/<ID>/<name>`; metadata `blobs/<ID>.json` = `{"v":1,"files":{"<name>":{"type":"image/png","trashedAt":null}}}`. A file present without a metadata entry (copied in by the user) has `type: ""` and is in use. `size` and `modifiedAt` come from the file. `putBlob` writes atomically (7.6) and replaces a trashed copy of the same name: the new bytes are put in use and the trashed copy is moved to `.postapad/recovered/<time>/attachments/<ID>/`, never deleted (the web backends drop it). Name collisions compare NFC + case folding.
- **Vault files**: `.postapad/<name>` for allowlisted names. Rev = first 16 bytes of SHA-256 over `"postapad-vault-file-rev-1" 0x00 name 0x00 bytes`, in hex. Invalid UTF-8 → `readOnly: "invalid-utf8"`, writes fail `read-only`. `expectedRev: null` uses create-new semantics.

### 7.6 Atomic writes and recovery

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

### 7.7 Lock

At start the sidecar creates `.postapad/lock` if missing and takes an exclusive OS lock on it (`std::fs::File::try_lock`, stable in the pinned toolchain). Failure → exit code 4. The lock is released when the process ends, including on a crash, so no stale-lock cleanup is needed. The CLI `verify` command does not take the lock (it never writes).

### 7.8 Watcher and external changes

- An OS watcher (recursive, on the vault root) feeds **paths**, not conclusions, to a debouncer that collects changed paths until 100 ms pass without new ones, or at most 2 s after the first one (coalescing only, never ordering). The batch then enters the writer queue as one reconciliation request.
- **Reconciliation is state-based**: for each path it stats and, when size or time differ from the cache, hashes the file, then compares with the cache and emits the difference as external events (`cause: 0` on the wire, so `origin: external` for every client). Because it compares states, the order in which the OS reports changes does not matter, a missed notification only delays an event until the next scan, and **the sidecar's own writes produce no echo**: the cache already holds their hash when the watcher reports them.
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
- If the OS watcher cannot start, or fails later, a polling scan every 5 s replaces it and the `status` frame says `watcher: "degraded"` (a failure while running also sends `reset`). Polling uses the same reconciliation. `off` means no detection at all (`--no-watch`).

### 7.9 Revisions

- `revisions/<ID>/index.json`: `{"v":1,"next":<seq>,"revisions":[RevisionInfo...],"pruned":[PruneRecord...]}`, revisions newest first, at most 50 pruning records.
- An entry's `authors` (section 3) is written only when non-empty and read leniently: an entry without it reads as unknown, and an `authors` value that is not a list, or list items that are not valid authors, are skipped (never "unreadable"). The format version stays 1. A sidecar older than this field ignores `authors` when reading and drops it from the entries whenever it rewrites the index (texts and every other field are kept).
- Revision id = the decimal sequence number (`"1"`, `"2"` …), unique per note. Revision text: `<seq>.md`, exact bytes of the stored note.
- `saveRevision`: write `<seq>.md` (atomic), then the new index (atomic). Prune by removing `<seq>.md` files only after the index without them is on disk. A crash leaves at worst a `<seq>.md` the index does not list; it is ignored and its number is never reused (`next` = 1 + max of the index's `next` and every `<seq>.md` present).
- `restoreRevision`: before-restore snapshot, note write, restore snapshot, index, in that order, each atomic; events as in section 3.
- Retention follows STORAGE.md and the shared retention fixtures; pruning only inside `saveRevision`/`restoreRevision` with a policy.

## 8. Conformance suite

`@postapad/core/storage/conformance` exports:

- `defineStorageConformance(name, harness, { describe, it })` — registers every case with a test runner.
- `runStorageConformance(harness)` — runs every case without a runner and returns results.
- `storageConformanceCases()` — the case list.

A case may be **pending**: its contract is written down but no backend implements it yet (`case.pending` holds the reason). Runners skip pending cases (`defineStorageConformance` registers them with the runner's optional `todo`, `runStorageConformance` reports them with `pending: true`). A case stops being pending in the change that implements it in every backend.

The harness supplies `create()` (a new, empty backend) and optionally `peer(backend)` (a second open instance over the same data, required when `externalChanges` is true), `reopen(backend)` (close and open the same data again, required when `persistent` is true), and `dispose(backends)` (delete the data after a case).

The suite covers: summary titles; `readMany` (request order, `null` for missing ids, trashed notes, malformed ids, after reopen); byte-exact storage of LF, CRLF, lone CR and mixed endings, BOM, missing final newline, Korean text in NFC and NFD, `---` in the body, unclosed code fences, unknown and oddly formatted frontmatter, astral characters and NUL, a newer format version, and a 1 MiB note; content-agnostic writes; identity rules; rev conflicts and concurrent writers; trash semantics (no implicit delete, restore into deleted groups, purge only from the trash); group rules; attachment bytes and copies; vault files (exact text, allowlist, `null`-rev creation, conflicts, no-op writes, events, not notes, peers, reopen); revisions (byte-exact snapshots, no duplicate of an unchanged text, newest-first listing, trash and purge, restore as new revisions with conflict checks and event order, the cap and its reports, peers, reopen, unsupported without the capability, authors kept as given and absent when none, authors on both restore revisions and after reopen, invalid authors rejected at and just past the limits); moving groups by rename and which notes it touches; style and organization keys in summaries; `trashGroup` (subtree trashing with one `trashedAt`, kept groups and attachments, restore into re-created folders, errors, event order, peers, reopen); event order and origin; cross-instance changes; persistence across reopen.

A backend is complete when the whole suite passes.

## 9. Note metadata and topics

Storage never interprets metadata beyond the summary. The organization and style keys of a note live in its frontmatter (FORMAT.md §3.3): `topics`, `color`, `shape`, `code`, `pinned`, `archived`. A summary carries their valid values in `metadata`, so a note list, a filter or a board needs no note text. The group is never a frontmatter key; it is the folder (`summary.group`).

- **Reading.** `@postapad/core` has accessors that apply the display rules of FORMAT.md: `noteColor` and `noteShape` (an unknown or missing name gives the default), `noteCodeMode` (`false`, `true` or a language id), `isPinned`, `isArchived`, `noteTopics`, `hasTopic` (topics compared by `topicKey`: trimmed, NFC, case-folded).
- **Writing.** A metadata change is a text write: read the note, apply `updateMetadata(text, patch)` (only the lines of the changed keys are rewritten, everything else stays byte-exact), and `write` it with the rev that was read. A conflict means the note changed meanwhile: read again and reapply the patch. `withTopic` / `withoutTopic` build the new `topics` list; an empty list removes the key.
- **Topic index.** Topics are not stored anywhere but in the notes. The app keeps an in-memory index (`TopicIndex`, `createTopicIndex`) built from `list()` summaries and updated from storage events: per topic its key, the spelling to show (the one most notes use; on a tie the first in UTF-16 code unit order) and the number of notes outside the trash that have it, plus the notes with a given topic. It can be rebuilt at any time and never writes. Archived notes are indexed; hiding them is the caller's choice.
- **Not in storage.** Board positions of pinned notes are device-local state, not note metadata.
