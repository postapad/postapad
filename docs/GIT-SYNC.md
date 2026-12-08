# Git sync (GitHub)

Status: built and shipped (web 0.113.0, desktop 0.2.0). The engine, the GitHub transport and fine-grained personal access token sign-in live in `packages/git-sync`; the web UI in `apps/web/src/git/`; the desktop side in `apps/electron/src/main/github/`. The GitHub App sign-in providers marked "later" below are not built. Scenario corpus: `fixtures/git-sync/`.

An opt-in way to keep a vault in a private GitHub repository: the user presses **Sync**, Postapad commits local changes and pushes them, pulls changes made on another device, and merges both. The repository is an off-device backup with full history. It is not end-to-end encrypted: GitHub can read the repository.

One engine, written in TypeScript and free of DOM, Node and Electron APIs, runs on the web and on the desktop. Only two pieces differ by platform:

| Piece | Web | Desktop |
| --- | --- | --- |
| `RepoTransport` (who makes the HTTP call) | GitHub REST client in the page | A narrow preload call; Electron main makes the request |
| `AuthProvider` (where the token comes from) | In the page; token wrapped at rest in IndexedDB | In Electron main; token in the OS keychain (`safeStorage`); the page never sees it |
| `StorageBackend` | IndexedDB backend | Folder vault through the sidecar (the only writer of the vault) |

The transport is GitHub's REST Git Data API (`git/refs`, `git/trees`, `git/blobs`, `git/commits`) on `https://api.github.com`. No git library is shipped and there is no `.git` folder in the vault.

## 1. Words

- **Base**: the commit this device last synced. Per device, per vault (section 4).
- **Remote head**: the commit the connected branch points at now.
- **Local**: the vault as `StorageBackend` reports it, mapped to repo paths (section 3).
- **Committed form**: the exact bytes a local note or file has in the repository.
- **Sync**: one run of section 5, started only by the user.

## 2. Repository layout

The repository has the folder vault layout ([STORAGE.md](STORAGE.md) section 7.1), so a clone opens as a desktop vault and GitHub's file view stays readable.

| Path | Committed | Note |
| --- | --- | --- |
| `**/*.md` notes (group = folder) | yes | |
| foreign `.md` files in note folders | desktop pushes them as found; never pulled | web neither writes nor deletes them |
| other user files (not `.md`) | no (not visible through `StorageBackend`) | a remote one is kept in the tree untouched |
| `attachments/<ID>/<name>` | yes, up to the size limit (section 8) | |
| `.postapad/vault.json` | yes | vault identity and settings |
| `.postapad/labels.json` | yes | labels are vault data |
| `.postapad/skills/<id>.md` | yes | the user's edited AI skill files (FORMAT.md section 5.5) |
| `.postapad/blobs/<ID>.json` | yes (derived, section 3.3) | media type and trash state of attachments |
| `.postapad/trash/**` | yes (derived, section 3.3) | trash is a state: if it were not committed, a trash on one device would look like a purge on another |
| `.postapad/git-skipped.json` | yes, when a file was left out | names and sizes of files over the size limit (section 8) |
| `.postapad/revisions/**` | no | device-local; git history takes its place |
| `.postapad/tmp/`, `lock`, `scan-index.json`, `recovered/` | no | caches, locks, device-local leftovers |
| `.postapad/git/` | no | reserved for device-local sync data |

On the first push (no base yet) Postapad writes this `.gitignore` at the repository root, only when the repository has none. An existing `.gitignore` is never changed.

```
.postapad/tmp/
.postapad/lock
.postapad/scan-index.json
.postapad/recovered/
.postapad/revisions/
.postapad/git/
```

The engine applies the same list itself (`NEVER_COMMITTED`): a path on it is never committed, pulled or deleted, whatever the `.gitignore` says. A path on the list that is already in the repository stays there untouched.

Object format: repositories created on GitHub use SHA-1 object ids. The engine treats ids as opaque lower-case hex strings. The blob id hasher is SHA-1 only: GitHub remotes are SHA-1, and a 64-character (SHA-256) id is never taken from the batched GraphQL read but read one by one.

## 3. Path mapping

### 3.1 Classifying repository paths

Every path of a tree has one kind (`RepoPathKind`):

| Kind | Path | Meaning |
| --- | --- | --- |
| `note` | `**/*.md` outside `attachments/` and dot folders, with valid frontmatter and a valid `id` | a note (identity = `id`, never the path) |
| `foreign` | as above but no valid id, invalid frontmatter, an invalid location, or a duplicate id | never rewritten, never pulled, never deleted |
| `attachment` | `attachments/<ID>/<name>` | attachment of note `<ID>` |
| `trash-note` | `.postapad/trash/notes/<ID>/<file name>` | a trashed note's file |
| `trash-meta` | `.postapad/trash/notes/<ID>/trash.json` | its trash record |
| `trash-attachment` | `.postapad/trash/attachments/<ID>/<name>` | a trashed attachment |
| `blob-meta` | `.postapad/blobs/<ID>.json` | attachment metadata |
| `vault-json` | `.postapad/vault.json` | |
| `vault-file` | `.postapad/<name>` on the vault file allowlist (`labels.json`) | |
| `skill-file` | `.postapad/skills/<id>.md` with `<id>` = `[a-z0-9][a-z0-9-]{0,39}` | an edited AI skill (vault file `skills/<id>.md`) |
| `gitignore` | `.gitignore` | |
| `ignored` | on the never-committed list | |
| `other` | anything else (non-`.md` files, unknown `.postapad/` files) | kept in the tree untouched |

The note rules (frontmatter, id, folder names, maximum size) are those of the folder vault scan, using the core parser, so web and desktop classify a tree the same way.

### 3.2 Local notes to paths

- **Desktop**: a note's path is its real file path (`NoteSummary.path`, capability `fileNames`).
- **Web**: IndexedDB has no file names, so the engine computes the path the folder vault would use:
  - If the note's group and display title are unchanged since the base, it keeps its path from the base index (a file renamed on another device keeps that name).
  - Otherwise: `<group>/` + the file name from core `fileNameFor` with the vault's `fileNaming` (read from the remote `.postapad/vault.json`, default `title`), resolved against the other paths of that folder with core `resolveCollision`.
  - A trashed note: `.postapad/trash/notes/<ID>/<file name>`, where the file name is the one its live path had.
- A path that differs only by naming (a collision suffix, a rename after a title change) is never a conflict; the remote path wins on pull and the next push converges.
- **Duplicate ids** in a tree: the file at the id's path in the base index stays the note; without one, the smallest path in UTF-16 code unit order. The others are foreign.

### 3.3 Derived files

Trash records and attachment metadata are files on the desktop but not on the web, so the engine derives their committed form from `StorageBackend` state on both platforms. All derived JSON is compact JSON with object keys sorted by UTF-8 bytes (code point order), no spaces, no final newline. This is the byte form the desktop sidecar writes (Rust `serde_json` with sorted maps); a desktop test compares derived bytes with the sidecar's files.

| File | Committed form |
| --- | --- |
| `.postapad/trash/notes/<ID>/trash.json` | `{"fileName":"<file name>","group":"<group>","trashedAt":<ms>,"v":1}` |
| `.postapad/blobs/<ID>.json` | `{"files":{"<name>":{"trashedAt":<ms or null>,"type":"<media type>"}},"v":1}`, only for attachments that are committed; no file when no entry is left |
| `.postapad/vault.json` (first push into a repository without one) | `{"fileNaming":"title","id":"<vault id>","postapadVault":1,"renameOnTitleChange":true}`. The web derives it; the desktop (file names from storage) asks the composition for the text through `GitSyncDeps.vaultJsonText` (the same bytes the sidecar writes when it creates the vault). |
| `.postapad/git-skipped.json` | `{"files":{"<repo path>":{"size":<bytes>}},"v":1}` (section 8) |

Two stability rules prevent changes from bouncing between devices:

- A `trash.json` is pushed only when the note enters the trash on this device (the remote has no `trash.json` for it) or the remote one names another group. Otherwise the remote bytes stay; a different `trashedAt` or a collision-suffixed `fileName` alone is never a change. (`StorageBackend.trash` sets its own time, so a pulled trash would otherwise differ.)
- A remote `vault.json` is never rewritten by the engine, and a local edit of it is never pushed after the first push: `vault.json` is device-local after that. It carries the vault's identity (`id`) and the naming settings of the folder it sits in, so pulling another device's copy could change this vault's identity and file names, and pushing an edit would need a vault-file write beyond `labels.json`. A user who wants a changed setting on every device edits it on each one (fixture `vault-json-device-local`).

## 4. Sync state

Device-local, per vault, never committed, never in a settings export. Type `SyncState`, stored through `SyncStateStore`:

- **Web**: records in the profile's git IndexedDB database (`<profile>-git-secrets`, the same database that holds the wrapped token), object store `sync`, keyed by vault id. Base index and blob id cache are separate records keyed by vault id.
- **Desktop**: two JSON files per vault in the app's user data folder (`git-state/<vault id>.json` with the state and the blob id cache, `<vault id>.base.json` with the base index; the vault id is the app's vault list id). The blob id cache is pruned to ids the base index lists. Electron main is the only reader and writer; the page reaches it through the narrow `github.syncState` IPC (DESKTOP.md sections 7 and 13.1), and each write is asynchronous: temp file, fsync, rename. Never inside the vault; forgetting the vault deletes the file with the token.

| Field | Meaning |
| --- | --- |
| `repo` | owner, name, branch (the default branch at connect time) |
| `auth` | which `AuthProvider` holds the token |
| `connectedAt` | when the vault was connected; the history view says that earlier history is on the device when a note's `created` is more than one day before it |
| `deviceLabel` | used in attachment conflict names; default `web` or `desktop`, editable |
| `base` | last synced commit and tree, or `null` before the first sync |
| `visibility`, `publicBarDismissed` | public-repository warning (section 9) |
| `mode` | `two-way`, or `push-only` while live sync owns the vault (git is then a backup and nothing is pulled) |
| `lastSync` | time, short outcome and head of the last sync, for the status line |
| `skippedPaths` | repo paths this device left out of its commits for size (its own `git-skipped.json` entries) |

The **base index** (`BaseIndex`) lists every file of the base tree with its blob id and, for notes, the note id, so notes are matched by id without re-reading the base. The **blob id cache** maps a local file's change key (`note:<ID>:<rev>`, `vault:<name>:<rev>`, `blob:<ID>:<name>:<size>:<modifiedAt>`) to its git blob id, so an unchanged note is never re-read or re-hashed.

Write order: the base index of a commit is stored before a state that points at that commit.

## 5. Engine algorithm

### 5.1 Trigger and lock

- A sync runs **only when the user presses Sync**. No timer, no sync at start, quit, focus or network change. Between syncs the status line shows the number of local changes not yet pushed (`pendingChanges`, storage reads only, no network).
- The whole sync holds the Web Lock `postapad:git-sync:<vault id>` (`ifAvailable`). If another window or tab holds it, the sync ends at once with outcome `locked`.
- Every step is ordered by `await`. The engine never uses a timer to order work; transports own their timeouts and retry backoff.

### 5.2 One sync

1. **Flush**: `flushSaves()` resolves when every pending editor save is in storage, so nothing shown as saved is missing from the commit.
2. **Check the repository**: `getRepo()`; record visibility (section 9). `canPush` false: fail with `forbidden`.
3. **Fetch**: `getHead(branch)`; if it differs from the base, `getCommit` and `getTree` of the remote head. A truncated listing fails the sync (`invalid-response`). If the vault has a base and the branch has no head (renamed, deleted, repository recreated), the sync stops with `branch-missing` before anything is planned: nothing is applied or pushed, and the user reconnects. A remote deletion of a note in the local trash is applied only when the remote head descends from the base commit; otherwise the sync stops with `history-rewritten` the same way (one `compare/{base}...{head}` request: `ahead` or `identical` descends, `behind`, `diverged` or a base GitHub no longer knows does not; a request that fails is a retryable network error, not `history-rewritten`).
4. **Read local**: list notes (live and trash), attachments, vault files; compute blob ids through the cache (`GitHasher`, SHA-1 of `blob <length>\0` + bytes); build the local tree in committed form.
5. **Plan** (three-way per note id and per path, section 7): base vs local vs remote gives a `PullPlan` (local applies), a `PushPlan` (one commit) and report items. Remote blob contents are fetched with `getBlob` only where a merge or an apply needs them.
6. **Apply** the pull plan (5.4).
7. **Push** (5.5), if the plan has changes.
8. **Advance the base**: store the base index, then the state with the new base and `lastSync`.

If the ref update in step 7 answers that the branch moved, the round starts again at step 3 with the same base. At most 5 rounds (`MAX_SYNC_ROUNDS`); then the sync ends with outcome `remote-moved` and the base unchanged.

`push-only` mode skips step 6 and resolves every both-sides case in favour of the local side; remote-only changes are kept in the tree.

### 5.3 Merging note text

- Line-based three-way merge (diff3) over the exact texts. Lines are split after each line ending; a line keeps its own ending (LF, CRLF or CR), so untouched lines stay byte-exact and a CRLF note stays CRLF.
- Hunks that touch different lines merge. Overlapping hunks that make the same change on both sides merge to that change. Any other overlap is a conflict.
- A merged text is accepted only if it parses with valid frontmatter whose `id` is the note's id; otherwise it is a conflict (reason `frontmatter`).
- `labels.json` uses the same merge without the frontmatter rule.
- Conflict markers are never written into a note.

### 5.4 Applying remote changes

All local changes go through `StorageBackend`, in plan order, each awaited before the next:

| Change | Call |
| --- | --- |
| New remote note | `create(text, {group})` (fails with `already-exists` if the id appeared meanwhile: re-plan) |
| Remote or merged text | `saveRevision` (reason `auto`, capability `revisions`) of the current text, then `write(id, text, {expectedRev})` |
| Group changed | `move(id, group, {expectedRev})` |
| Trashed / restored / purged | `trash` / `restore` / `purge` with `expectedRev` |
| Attachment added or changed | `putBlob(noteId, name, bytes, {type})`, type from the remote `blobs/<ID>.json`, else `""` |
| Attachment trashed / restored | `trashBlob` / `restoreBlob` |
| `labels.json` | `writeVaultFile("labels.json", text, {expectedRev})`, `null` when it does not exist yet |
| Skill file added / changed | `writeVaultFile("skills/<id>.md", text, {expectedRev})`, `null` when it does not exist yet |
| Skill file deleted on the remote (unchanged here) | `trashVaultFile("skills/<id>.md", {expectedRev})`: it moves to the vault's trash, never a hard delete |

- `expectedRev` is the rev the plan read. A `conflict` (an editor save, or an external edit on the desktop, landed meanwhile) leaves that note alone for this sync: it is reported (`apply-retry`), left out of the push, and the base is not advanced past it. The next sync plans it again. On the desktop the sidecar's atomic write re-checks the file, so an external write during a pull is never overwritten.
- **Held back**: the engine reads the ids of notes another window holds the edit lock of once per sync (web, `GitSyncDeps.heldNoteIds`). Before planning, a held note is treated like a push-only one: no operation is planned for it (no write, no `Conflict:` copy, no merge, purge or edit-kept report item) and it is left out of the push, local edits included. If the remote changed it, the report says `apply-held` and nothing else. The base still advances for the rest of the vault, but the held notes keep their entries from the older base (`SyncBase.held`), so only they are planned again; while that list is set the remote view is read from the tree. When the lock is free, the next sync plans the note normally (a note changed on both sides gets the usual single conflict copy).
- **Resumable**: the base moves only after every apply and the push succeeded. A crash, a lost connection or an unknown outcome just means the next sync runs again; files already applied now equal the remote and are no-ops.

### 5.5 Push

- Changes are the paths where the local committed form differs from the remote head after the pull: text files inline (`TreeChange` with `text`), binary attachments through `createBlob` then by `sha`, deletions as `delete`. Paths are ordered in UTF-16 code unit order.
- Large pushes (first push of a large vault) are split into tree requests of at most 500 files or 5 MiB each, chained through `baseTree`, then one commit.
- **Commit message**: only the save time of the sync, local time, ISO-8601 with offset and second precision, for example `2026-12-06T14:03:22+09:00` (core `formatDateTime`). No titles, counts, device names or user text. The author is the GitHub user of the token.
- The ref update is a fast-forward check: `updateRef({branch, sha, expected: parent})`. GitHub answers 422 when the branch moved; the transport turns that into `{ok: false, reason: "remote-moved"}`.
- An empty repository (no branch): the first commit has no parent and `expected: null`.

## 6. Interfaces

All in `packages/git-sync/src`.

### 6.1 `RepoTransport`

One method per allowlisted operation: `getRepo`, `getHead`, `getCommit`, `compareCommits`, `getTree`, `getBlob`, `createBlob`, `createTree`, `createCommit`, `updateRef`, `listPathHistory` (history view). Rules:

- Bound to one repository at construction (the connected owner/name). No method accepts a URL, a header or another repository.
- Owns timeouts, retries with backoff for transient failures (network, 5xx, secondary rate limits) and resumable chunked uploads. A write that timed out is reported as `timeout`; the engine re-reads before it retries.
- Empty repositories: GitHub answers 409 `Git Repository is empty.` to blob and tree creation (and to reading a ref) until the repository has one commit. The transport then creates an empty `.gitkeep` through the contents API once and repeats the call; the engine leaves that file untouched. When the synced branch is the default branch, the first ref creation then answers 422 and the engine's next round merges on top of the `.gitkeep` commit.
- Desktop: the page calls a preload function with an operation name and arguments; main checks the name against the allowlist, the arguments' shapes and sizes, pins the repository stored with the vault's git settings, adds the token and calls only `https://api.github.com`.

### 6.2 `AuthProvider`

`{ id, status(), getToken(), refresh?(), signIn?(), signOut() }`. Used by the transport implementation, never by the engine. Providers:

| Id | How | Where |
| --- | --- | --- |
| `pat` | The user pastes a fine-grained personal access token limited to one repository, Contents read and write, with an expiry | web and desktop (first) |
| `github-app-device` | GitHub App device flow; needs only the public client id | desktop (later) |
| `github-app-web` | GitHub App code flow with PKCE through a small stateless token exchange endpoint (it adds the client secret; it never sees note content) | web (later) |

Adding a provider changes nothing in the engine.

### 6.3 Errors

Every rejection matches `GitSyncErrorInfo { code, message, status?, retryAfterMs? }`. Codes: `signed-out`, `unauthorized`, `forbidden`, `not-found`, `rate-limited`, `remote-moved`, `too-large`, `network`, `timeout`, `server`, `invalid-response`, `storage`, `locked`, `cancelled`, `branch-missing`, `history-rewritten`, `blocked` (the app's own request fence refused; never retried). Messages are English and never contain a token, a note title or note text.

### 6.4 Engine

`GitSyncEngine { sync(options?), pendingChanges() }` built from `GitSyncDeps`: `vaultId`, `storage` (`StorageBackend`), `transport`, `state` (`SyncStateStore`), `hasher` (`GitHasher`), `lock` (`SyncLock`), `clock` (`Clock`), `newId()` (ULIDs for conflict copies), `flushSaves()`. `sync` never throws: the outcome and any error are in the `SyncReport`. Planning types: `MergeResult`, `LocalApply`, `PullPlan`, `PushPlan`, `SyncPlan`.

## 7. Merge and conflict rules

Three-way per note id (notes) or per path (other files), base = the base commit.

| Row (`MergeRow`) | Case | Result | Report |
| --- | --- | --- | --- |
| `one-side` | Changed on one side only (edit, new note, trash, restore, move, purge, attachment, labels) | Take that side | — |
| `note-both-changed` | Note text changed on both sides | Three-way merge (5.3); written locally and pushed | `merged` |
| `note-conflict` | Overlapping hunks, or the merge has invalid frontmatter or another id | The remote version stays at the note's id (it is already shared). The local version becomes a new note: new id, title `Conflict: <title>`, same group, pushed in the same sync | `conflict-copy` |
| `conflict-resolution` | The user resolves a `Conflict:` note in the diff view: keep remote, keep local, keep both (default) or merge by hand | The result is ordinary local changes (the note's text, the `Conflict:` note moved to the trash), pushed on the next Sync | — |
| `attachment-both-changed` | Attachment changed on both sides | Remote bytes stay under the name; local bytes kept as `<stem> (conflict <device label>)<.ext>` and pushed | `attachment-conflict-copy` |
| `labels-both-changed` | `labels.json` changed on both sides | Three-way merge; on conflict the remote file stays and the local text is kept in the report (with a copy button) and, so it survives a reload, in a new note `Conflict: labels.json` (root group, the text in a fenced `json` block), created before the remote text is written | `merged` / `labels-conflict` |
| `skill-files` | `.postapad/skills/<id>.md`, per path | One side changed: take it. Both changed: three-way text merge (`merged`); on a conflict the remote text stays and the local text is written first as `skills/<id>-conflict-<6 chars>.md` (the 6 characters come from `newId()`; a copy with the same text is reused by a rerun), pushed in the same sync. Deleted on one side and edited on the other: the edit wins (`edit-kept-over-trash` / `edit-kept-over-purge`). Deleted on the remote and unchanged here: trashed locally. Trashed here: deleted in the repository commit. A file that is not UTF-8 text is left alone on both sides | `merged` / `conflict-copy` (path + `otherPath`) |
| `edit-vs-trash` | Edited on one side, trashed on the other | The edit wins; the note stays (or becomes) live | `edit-kept-over-trash` |
| `edit-vs-purge` | Edited on one side, purged on the other | The edit wins; the file is added again (remote) or the note created again with its id (local) | `edit-kept-over-purge` |
| `remote-purge-of-local-trash` | Gone from the remote; in the local trash and unchanged since the base, where it was also in the trash | Purge locally (the user purged explicitly; the text stays in git history) | `purge-applied` |
| `remote-purge-of-live-note` | Gone from the remote; live and unchanged here | Keep it and push it again (a remote deletion never deletes a live note) | `purge-skipped-live` |
| `remote-delete-of-skill` | A skill file gone from the remote; unchanged here | Moved to the vault trash (`.postapad/removed/` or the browser trash), listed in the report, restorable from the AI skills dialog | `trash-applied` |
| `moved-both` | Moved or renamed on both sides | Remote path wins; text by the rows above | `moved-both` |
| `duplicate-id` | One id at two paths | One file is the note (3.2), the other foreign; never rewritten | `duplicate-id` |
| `unrepresentable-remote` | Remote file the app does not manage (`foreign`, `other`, `ignored`) | Left in the tree untouched; never pulled, never deleted | `untouched-remote` (when it first appears) |
| `large-file` | Local file over the size limit | Section 8 | `large-file-skipped` / `large-file-warning` |

**Order.** The copy is created first and the original is overwritten with the remote text afterwards, so a crash or failure in between never loses the local version. A rerun finds the copy by its group, title and identical body and reuses it (one copy). If the original's write is skipped (`apply-retry`) the copy stays. The same holds for the `Conflict: labels.json` note.

**Conflict copy text.** Title: `Conflict: ` + the first 80 code points of the local version's display title (NFC). Stored data, never translated. If the local text has valid, editable frontmatter: core `updateMetadata(local, {id: <new id>, title, updated: <save time>}, {allowIdChange: true})`, so every other key and the body stay byte-exact. Otherwise: core `createNoteText({id, created, updated, title}, <whole local text>)`, so nothing of the local text is dropped. The copy's path follows 3.2.

**Not covered by a fixture yet**: a note trashed here but live at the base while the remote deleted it (the trash is pushed, nothing is purged).

## 8. Large files

- A file larger than 50 MiB (`MAX_COMMIT_FILE_BYTES`, 52,428,800 bytes) is never committed. It stays on the device. Its path and size go into `.postapad/git-skipped.json`, its entry is left out of the committed `blobs/<ID>.json`, and the report lists it (`large-file-skipped`). Other devices show the attachment as existing, with name and size, and a message that the file can be fetched through the relay server (planned, no date given).
- A committed file larger than 25 MiB (`WARN_COMMIT_FILE_BYTES`) gets a warning in the report.
- `git-skipped.json` entries are added by the device that skips the file and removed by that device when the file is gone or committed; entries other devices added are kept. The device remembers which entries it added in its sync state.
- No Git LFS.

## 9. Privacy and security

- **Private by default.** Connecting reads the repository's visibility. A public repository is not blocked, but a warning bar at the top of the app says that notes, titles, attachments and history are public. The bar can be dismissed; the dismissal is remembered per repository and reset when the visibility changes. Every sync checks the visibility again.
- **No third party in the data path.** Notes go only to `https://api.github.com`. No CORS proxy is ever used. The optional token exchange endpoint (web sign-in) sees tokens, never notes.
- **Network.** No request is made until the user connects a repository. On the web, `https://api.github.com` is listed in the CSP `connect-src` with its reason, and the startup connect lock admits it only while the profile has a git backup (a per-profile startup flag; the first connect needs one reload, which Settings offers); on the desktop the page CSP is unchanged because Electron main makes the call.
- **Tokens** never appear in logs, settings exports, debug reports, crash reports or URLs. When the debug log and report land, their scrub must mask `ghp_`, `github_pat_`, `ghu_` and `ghr_` prefixes; until then the page writes only masked error text to the console (`maskGithubTokens`). Web: encrypted at rest with a non-extractable key in the profile's IndexedDB, or kept in memory only ("don't remember on this device"). Desktop: Electron main with `safeStorage`; in memory for the session when encryption is unavailable.
- **Minimal scope.** Fine-grained token: one repository, Contents read and write. GitHub App: Contents read and write, Metadata read, installed on selected repositories. The app never creates repositories.

## 10. Scenario fixtures (fake GitHub)

`fixtures/git-sync/scenarios/<id>.json`, one scenario per file, language-neutral JSON. Every row of section 7 has at least one scenario; `packages/git-sync/test/fixtures.test.ts` checks the shape of every file.

```json
{
  "format": 1,
  "id": "note-conflict-overlap",
  "row": "note-conflict",
  "description": "...",
  "env": { "now": "2026-12-06T14:03:22+09:00", "newIds": ["01JG..."], "deviceLabel": "laptop", "fileNaming": "title" },
  "base": { "<path>": { "text": "..." } },
  "local": { "<path>": { "text": "..." } },
  "remote": { "<path>": { "base64": "..." } },
  "expected": {
    "local": { },
    "remote": { },
    "commit": { "message": "2026-12-06T14:03:22+09:00" },
    "report": [ { "kind": "conflict-copy", "noteId": "...", "path": "...", "newNoteId": "...", "otherPath": "..." } ]
  }
}
```

- A **tree** maps repository paths (`/`-separated, keys sorted in UTF-16 code unit order) to one entry: `{"text": "<exact UTF-8 text>"}`, `{"base64": "<bytes>"}`, or `{"synthetic": {"size": <bytes>, "byte": <0-255>}}` (a file of `size` copies of `byte`, for size limits).
- `base`: the tree of the base commit, `null` for the first sync. `remote`: the tree at the remote head, `null` for an empty repository. The fake server holds the base commit (when not `null`) with the remote head on top of it.
- `local`: the device's vault in committed form (section 3), only what storage manages. A test harness builds a `StorageBackend` from it (notes from `.md` paths, trash from `.postapad/trash`, attachments and their types from `attachments/` and `blobs/`, `labels.json`), and the sync state from `base`.
- `env`: the clock (`now` is also the commit message), the ids `newId()` returns in order, the device label and the `fileNaming` used for web paths.
- `expected.local`: the local vault after the sync, in committed form. `expected.remote`: the tree at the branch head after the sync. `expected.commit`: `null` when nothing is pushed (then `expected.remote` equals `remote`), else the commit message. `expected.report`: the report items in order (`kind` from `SYNC_REPORT_KINDS`; other fields only when set).
- Runs pass when the trees and report match exactly, and a second sync right after is `up-to-date` with no commit.

**Live smoke test.** The fake GitHub encodes assumptions about real GitHub; `packages/git-sync/test/live-github.test.ts` checks them against a real private scratch repository (first push into an empty repo, second-device pull, the 422 ref-moved retry, a conflict copy, trash, a binary attachment, path history). It is skipped unless both `POSTAPAD_GIT_LIVE_REPO` (`owner/name`) and `POSTAPAD_GIT_LIVE_TOKEN` (a token with Contents: write on that repo) are set, so CI never runs it. Set the token from the environment without typing it into a command line (for example in PowerShell `$env:POSTAPAD_GIT_LIVE_TOKEN = (gh auth token)`, then `node scripts/vitest.mjs run packages/git-sync/test/live-github.test.ts`). Each run syncs its own `smoke-<timestamp>` branch (set `POSTAPAD_GIT_LIVE_BRANCH` to choose one, e.g. the default branch of a still-empty repo); it takes about a minute. Use a throwaway repository: the test only writes generated notes.

## 11. Repository history of a note

Opened from the local history dialog ("Repository history...") or the Notes menu; a second command lists notes deleted from the repository.

- **Commits**: `listPathHistory(branch, path)` for the note's path at the base commit (found by note id in the base index), newest first, paged. A note never synced has no path and says so. Renames and moves are followed: when a path's history ends, the commit that created the path is compared with its parent; the file that disappeared there with the same blob (or, reading at most 5 candidates, the same note `id`) is the previous path, and the next page continues from that parent commit with it (`listPathHistory` accepts a commit sha as well as the branch). The deleted-notes list pages the same way, 20 commits at a time ("Show older commits"). Closing the dialog returns focus to its opener.
- **Text at a commit**: the commit's tree gives the blob, shown with the same line diff as the local history, against the current note.
- **Restore**: a normal write through `StorageBackend` with `expectedRev`. The replaced text is first kept as a local snapshot, so nothing is lost; the next Sync pushes the result.
- **Deleted notes**: the last 20 commits (first parents) are scanned for note files that disappeared. One restores as a new note: new id, title `Recovered: <title>` (core `copyTitle`), same folder.
- **Earlier history**: when the vault was connected more than one day after the note's `created`, the view says that earlier history is on this device (local revisions) or from before git was connected, not in the repository. Otherwise no line.

## 12. Limits (10,000-note vault)

Measured with the fake transport (`packages/git-sync/test/engine-scale.perf.test.ts`, opt-in: `POSTAPAD_PERF=1 node scripts/vitest.mjs run packages/git-sync/test/engine-scale.perf`; never part of the normal run). One device pushes 10,000 small notes, then a second device pulls them. Times are CPU time of the engine plus the fake, not network time.

| | Requests | Fake-transport time |
| --- | --- | --- |
| First push | 25: 21 `POST /git/trees` (chunks of 500 files, file content inline), 1 commit, 1 ref update, 2 reads | about 10 s |
| First pull | 105: 100 `POST /graphql` (100 blobs each), 1 `GET /git/blobs/<sha>`, plus repo, ref, commit and tree reads (before batching: 10,005, one blob read per note) | about 0.5 s |

Against GitHub's limits:

- Primary REST limit, 5,000 requests per hour per authenticated user: a first push uses 25 and a first pull about 5. Notes are read in batches through the GraphQL API (`POST /graphql`, `github-graphql.ts`): one request reads up to 100 blobs with `repository { object(oid) { ...on Blob { isBinary isTruncated text } } }` aliases. This has no connections, so a request costs 1 point of the separate GraphQL allowance (5,000 points per hour) and is far below the 500,000 node limit; a 10,000-note first pull costs about 100 points. Binary, truncated, missing and not-UTF-8 blobs, and every blob when GraphQL is refused, are read one by one with the REST blob read, and the engine accepts a batched blob only when it hashes to its blob id. At most 3 GraphQL requests run at once. A batch that fails with a server error or timeout is halved down to 10 blobs and then read through REST; a GraphQL rate limit (403 or 429, or a `RATE_LIMITED` error) or refusal switches the rest of the read to REST, whose own rate-limit answers (`Retry-After`, `x-ratelimit-reset`) are waited for up to one minute and otherwise end the sync with `rate-limited` and the wait time. The first failure stops the other workers, and a cancelled sync stops between requests. Fetched blobs live only for the sync, so a rate-limited first pull starts its reads again next time (about 100 points); nothing is applied before the reads finish, so nothing is lost. Later syncs fetch only changed notes.
- Secondary limits (content creation, roughly 80 content-creating requests per minute and 500 per hour): the push sends content inside tree requests, so 21 creating requests stay well below them.
- On the desktop, main's pinned fetch lets `POST https://api.github.com/graphql` through only for exactly this blob query on the connected repository (no other query, field or repository).

State store on the desktop (main process), 10,000 entries in the base index: saving the index and the blob id cache and loading them again block the main event loop for at most about 6 ms at a time (before: a single block of about 8 ms for the save, growing linearly; at 50,000 notes 86 ms before, 29 ms now). Measured by `apps/electron/src/main/github/state-store.perf.test.ts` (opt-in with `POSTAPAD_PERF=1`).
