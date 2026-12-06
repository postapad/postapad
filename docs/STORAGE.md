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
| Revision | A snapshot of a note's exact text (capability `revisions`): `id` (opaque, unique within the note), `at`, the `noteRev` it was copied from, `size`, `reason` (`auto`, `manual`, `before-restore`, `restore`), `restoredFrom`. Local to the device; not part of the note file or of an export. |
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
| `trashBlob(noteId, name)` / `restoreBlob(noteId, name)` | Moves one attachment to the trash, or brings it back. The bytes are kept and `getBlob` still reads them; `putBlob` of the same name replaces a trashed one and puts it in use. The note must exist and not be in the trash (`trashed`); no such attachment: `not-found`; already in that state: no change, no event. Emits a `blob` event (`trashed` / `restored`). |

Names follow the segment rules above. Attachment bytes are removed only by `purge` of their note; `trashBlob` only hides one attachment (it still counts as stored and is still referenced by the orphan sweep).

Without the capability, all calls above fail with `unsupported`.

### Vault files (capability `vaultFiles`)

Postapad keeps some vault-level data next to the notes, in `.postapad/` (FORMAT.md §5.1). Storage carries these files as exact text, with the same rules as note text, but they are not notes: they are never listed, trashed, moved or counted as notes, and they have no group.

| Operation | Behaviour |
| --- | --- |
| `readVaultFile(name)` | `name`, exact `text`, `rev`, `size` (UTF-8 bytes), `modifiedAt`, `readOnly`. A file that does not exist: `not-found`. |
| `writeVaultFile(name, text, {expectedRev})` | Creates or replaces the file with exactly `text`. `expectedRev` is required: the rev last read, or `null` for "must not exist yet". A different stored state fails with `conflict` (`currentRev` is the stored rev, or `null` when there is no file). The content is never validated (an invalid JSON file is stored as given); only text that cannot be encoded as UTF-8 is rejected (`invalid-input`). Writing the stored text is a no-op: same rev, no event. |

- `name` is relative to `.postapad/` and must be on the allowlist, compared exactly (`labels.json`; not `Labels.json`, not `.postapad/labels.json`). Anything else: `invalid-input`. The list grows with the app; a backend maps each name to its own place (a folder vault: the file `.postapad/<name>`).
- There is no delete. The app never removes a vault file; a user may do so outside the app.
- A folder vault that finds bytes that are not UTF-8 returns `readOnly: "invalid-utf8"` (with a lossy `text`) and fails `writeVaultFile` with `read-only`.
- Without the capability both calls fail with `unsupported`.

### Revisions (capability `revisions`)

A local revision history of each note. Snapshots are exact copies of the **stored** text (never unsaved editor text), so a revision is byte-exact like the note.

| Operation | Behaviour |
| --- | --- |
| `listRevisions(noteId)` | `{ revisions, pruned }`: the note's revisions, newest first, and its pruning records (`at`, `count`, `size`; newest first, at most 50). Works for trashed notes. No note: `not-found`. |
| `readRevision(noteId, revisionId)` | The revision with its exact `text`. Unknown revision: `not-found`; an empty or overlong id: `invalid-input`. |
| `saveRevision(noteId, {reason?, retention?})` | Copies the stored text as a new revision (`reason` `auto`, the default, or `manual`). If the newest revision already has exactly this text nothing changes: the call returns it with `created: false` and emits nothing. A trashed note: `trashed`. With `retention`, prunes in the same step (below). Events: `revision`/`saved`, then `revision`/`pruned` when something was removed. |
| `restoreRevision(noteId, revisionId, {expectedRev, retention?})` | Makes a revision's text the note's text without overwriting history. In one step: the replaced text becomes a `before-restore` revision (unless the newest revision already holds it, which is then reported as `before`), the note gets the revision's text exactly (new rev), and that text becomes a new `restore` revision with `restoredFrom`. `expectedRev` is required (`conflict` on a mismatch); a trashed note: `trashed`; unknown revision: `not-found`. If the note already has the revision's text nothing changes (`changed: false`, no events). Events: `revision`/`saved` (before-restore), `note`/`updated`, `revision`/`saved` (restore), then `revision`/`pruned`. |

- **Retention** (`RetentionPolicy`, default `DEFAULT_RETENTION`): every revision younger than `keepAllDays` (7) is kept; between that and `dailyDays` (90) the newest `auto` revision of each UTC day; older ones the newest `auto` revision of each 7-day period counted from the epoch. Thinning runs again on every save or restore that passes a policy, over all of the note's revisions. Buckets are absolute (UTC days and 7-day periods counted from the epoch), so a newer revision never joins an older bucket and the revision kept for a bucket stays its keeper; the cap below can still remove any kept revision. `manual`, `before-restore` and `restore` revisions are not thinned. Then at most `cap` (200) revisions per note remain: the oldest `auto` ones go first, other ones only after the last `auto` one. The newest revision and the revisions the call itself made are never removed. The planner is `planRetention` in `@postapad/core`; every backend uses it.
- **Pruning is never silent.** A backend prunes only inside `saveRevision`/`restoreRevision` when the caller passes `retention`; the result lists every removed revision, a `pruned` event is emitted, and a pruning record is kept in the note's history. There is no other way revisions disappear, except `purge` of the note.
- **Lifecycle.** Revisions follow their note: `trash` and `restore` keep them, `purge` removes them with the note. They are never listed, exported or counted as notes.
- **Storage full.** A failing snapshot or restore (`quota-exceeded`) changes nothing: the note, its text and every revision stay as they were. Nothing is pruned to make room.
- Revision ids come from the same counter as note revs. Without the capability all four calls fail with `unsupported`.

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

New flags may be added; a missing flag means "not supported". Planned directions: full-text search inside the backend, presence/locks for shared vaults, notes without an id addressed by path (files from other apps in a folder vault, FORMAT.md §4).

## 7. Backend notes

- **Text encoding.** A backend that stores bytes writes UTF-8 without adding a BOM (a BOM in the text is a U+FEFF character and is stored as such). When it reads a file that is not valid UTF-8, it reports `readOnly: "invalid-utf8"` and fails `write` to that note with `read-only` so the original bytes are never replaced.
- **Folder vaults.** The group of a note is its folder (FORMAT.md §5.2); the file name follows the vault's naming setting and is not identity. Trash location is backend-defined but must be restorable through `restore`.
- **Folder vault on disk and the desktop sidecar.** Layout, rev derivation, trash location, external-change mapping and the call protocol of the desktop folder vault are in [desktop/SIDECAR-PROTOCOL.md](desktop/SIDECAR-PROTOCOL.md) (section 11, Folder vault on disk); its TypeScript client is `packages/sidecar-client`.
- **Browser storage.** All origin-shared names (databases, keys, channels, locks) start with `postapad`. The group is stored as a field of the note's summary. Vault files are rows of the database's `meta` store under `vault:<name>`; their revs come from the same counter as note revs.
- **Profiles in the browser.** A profile is one vault on the device. The default profile keeps every name listed here unchanged (database `postapad-notes`, keys `postapad:*`, lock `postapad:vault`). Any other profile `<ID>` (an upper-case ULID) uses the database `postapad-p-<ID>-notes` (its OPFS folder has the same name), and `postapad:p:<ID>:` before the key, lock and channel names (`vault`, `windows`, `note-<note id>`, `pending:<note id>`, `window:<note id>`, `board:layout`, `group-expanded`, `settings` and so on); note windows are named `postapad-note-<ID>-<note id>`. Each database announces changes on its own channel, `postapad:storage:<database name>`. The registry of profiles is the key `postapad:profiles` (written under the Web Lock `postapad:profiles`); a lost registry is rebuilt from the databases that exist. Which profile a page uses: the `profile` address parameter, then the tab's remembered choice, then the registry's last profile. The names come from one core function; apps/web has a test that fails on any other `postapad` store-name literal.
- **Revisions in the browser (IndexedDB schema version 3).** Revision rows (`noteId`, `seq`, `at`, `noteRev`, `size`, `reason`, `restoredFrom`; the id is `String(seq)`) are in `revisions` and their texts in `revisionTexts`, both keyed by `[note id, seq]`, so listing a history reads no text. A note's pruning records are the `meta` row `revlog:<note id>`. A snapshot, a restore with its note write, and pruning each run in one transaction with the note's rows. Version 3 only adds these two stores; opening a version 2 database adds them in the version-change transaction.
- **Browser storage layout (IndexedDB schema version 2).** A note's exact text is one row of `texts`; its summary sits in a row of `summaries` that holds every summary of the notes outside (`n…`) or inside (`t…`) the trash whose id ends in the same character. Both are written in the same transaction. `list` therefore never reads a note text, and reads at most 32 rows per trash state however large the vault is (each row read has a fixed cost, so per-note summary rows were the slow part of listing; in exchange a write rewrites one bucket, about 1/32 of the summaries). Version 1 kept summary and text in one `notes` row per note; opening a version 1 database upgrades it in the version-change transaction (texts to `texts`, summaries with their new `title` into buckets, then `notes` is dropped). The upgrade is all or nothing and keeps every text, rev, time, group, trash state, attachment and vault file. A tab still running an older app version is closed by the upgrade (`onversionchange`) and asked to reload. A failed upgrade (e.g. storage full) leaves version 1 as it was; the app then runs on volatile storage and does not recover pending text into it. An app version that finds a newer schema version than it knows (a stale cached build) leaves the database alone, stays read-only and asks for a reload.
- **Attachment files in the browser.** Where the origin-private file system (OPFS) works, attachment bytes are files in `<database name>/<note id>/` with backend-chosen names, and the `blobs` row names its file; elsewhere the bytes are in the row. The file is written before its row is committed, so a crash can leave a file no row refers to. Once a day, after recovery, the tab that may write moves such files to `<database name>/postapad-trash/` when all of these hold: the name has the generated shape, the note exists (in or out of the trash), no row refers to the file (rows are read after the files are listed) and the file is more than 24 hours old (a missing or future date counts as new). A quarantined file that a row refers to again is moved back, by the sweep or by the next read of the attachment; one that stays unreferenced is deleted 7 days after it was quarantined. Files in the folder of a note the database does not have are never touched (after a database reset they would be the only copy). The sweep never runs on volatile or read-only storage.

## 8. Conformance suite

`@postapad/core/storage/conformance` exports:

- `defineStorageConformance(name, harness, { describe, it })` — registers every case with a test runner.
- `runStorageConformance(harness)` — runs every case without a runner and returns results.
- `storageConformanceCases()` — the case list.

A case may be **pending**: its contract is written down but no backend implements it yet (`case.pending` holds the reason). Runners skip pending cases (`defineStorageConformance` registers them with the runner's optional `todo`, `runStorageConformance` reports them with `pending: true`). A case stops being pending in the change that implements it in every backend.

The harness supplies `create()` (a new, empty backend) and optionally `peer(backend)` (a second open instance over the same data, required when `externalChanges` is true), `reopen(backend)` (close and open the same data again, required when `persistent` is true), and `dispose(backends)` (delete the data after a case).

The suite covers: summary titles; `readMany` (request order, `null` for missing ids, trashed notes, malformed ids, after reopen); byte-exact storage of LF, CRLF, lone CR and mixed endings, BOM, missing final newline, Korean text in NFC and NFD, `---` in the body, unclosed code fences, unknown and oddly formatted frontmatter, astral characters and NUL, a newer format version, and a 1 MiB note; content-agnostic writes; identity rules; rev conflicts and concurrent writers; trash semantics (no implicit delete, restore into deleted groups, purge only from the trash); group rules; attachment bytes and copies; vault files (exact text, allowlist, `null`-rev creation, conflicts, no-op writes, events, not notes, peers, reopen); revisions (byte-exact snapshots, no duplicate of an unchanged text, newest-first listing, trash and purge, restore as new revisions with conflict checks and event order, the cap and its reports, peers, reopen, unsupported without the capability); moving groups by rename and which notes it touches; style and organization keys in summaries; `trashGroup` (subtree trashing with one `trashedAt`, kept groups and attachments, restore into re-created folders, errors, event order, peers, reopen); event order and origin; cross-instance changes; persistence across reopen.

A backend is complete when the whole suite passes.

## 9. Note metadata and topics

Storage never interprets metadata beyond the summary. The organization and style keys of a note live in its frontmatter (FORMAT.md §3.3): `topics`, `color`, `shape`, `code`, `pinned`, `archived`. A summary carries their valid values in `metadata`, so a note list, a filter or a board needs no note text. The group is never a frontmatter key; it is the folder (`summary.group`).

- **Reading.** `@postapad/core` has accessors that apply the display rules of FORMAT.md: `noteColor` and `noteShape` (an unknown or missing name gives the default), `noteCodeMode` (`false`, `true` or a language id), `isPinned`, `isArchived`, `noteTopics`, `hasTopic` (topics compared by `topicKey`: trimmed, NFC, case-folded).
- **Writing.** A metadata change is a text write: read the note, apply `updateMetadata(text, patch)` (only the lines of the changed keys are rewritten, everything else stays byte-exact), and `write` it with the rev that was read. A conflict means the note changed meanwhile: read again and reapply the patch. `withTopic` / `withoutTopic` build the new `topics` list; an empty list removes the key.
- **Topic index.** Topics are not stored anywhere but in the notes. The app keeps an in-memory index (`TopicIndex`, `createTopicIndex`) built from `list()` summaries and updated from storage events: per topic its key, the spelling to show (the one most notes use; on a tie the first in UTF-16 code unit order) and the number of notes outside the trash that have it, plus the notes with a given topic. It can be rebuilt at any time and never writes. Archived notes are indexed; hiding them is the caller's choice.
- **Not in storage.** Board positions of pinned notes are device-local state, not note metadata.
