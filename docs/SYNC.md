# Live sync (co-editing)

Status: specification, version 1. Document model, materialization, external rebase, lineages and the hub are built in TypeScript (`packages/sync`) and Rust (`crates/postapad-sync`); the web editor binding and presence are built in `apps/web/src/editor/collab/`. Shared corpus: `fixtures/sync/` (contract: [fixtures/sync/README.md](../fixtures/sync/README.md)).

Live sync lets several people edit the same note at the same time: in a live share from a desktop or browser, through a home desktop that serves its vault, or through a `postapad-server`. It is a different feature from [git sync](GIT-SYNC.md), which merges whole vaults when the user presses **Sync**.

Ground rules:

- **The Markdown file stays the truth.** The CRDT state is derived, device-local and disposable. Deleting it loses no note text; at worst the next session starts a new lineage (section 7).
- **Byte-exact.** The file a session writes is exactly what a normal save of the same text would write: line endings (CRLF, lone CR, LF) as stored, BOM, frontmatter formatting, unknown keys, comments, Korean text and emoji are kept byte for byte.
- **One writer per vault.** Only the hub writes the note file (section 2).
- **Correctness never depends on timing.** Every ordering in this document is a queue or an explicit sequence, never a timer.
- **Nothing is lost.** An edit the hub refuses, or one that cannot be merged, becomes a `Conflict:` copy, never a silent drop.

Engines: [Yjs](https://github.com/yjs/yjs) 13.6.x in TypeScript and [yrs](https://github.com/y-crdt/y-crdt) (with its `sync` feature) in Rust. Both use the Yjs **v1 update format**, garbage collection on, and **UTF-16 offsets** (`yrs::OffsetKind::Utf16`). Sync and awareness framing is y-protocols 1.0.x.

## 1. Words

| Word | Meaning |
| --- | --- |
| **Hub** | The device or server that holds the vault and runs the session for a note: the desktop sidecar, a browser (live note share only), or `postapad-server`. |
| **Guest** | Any other participant. Guests talk only to the hub, never to each other. |
| **Replica** | One copy of a note's document: the hub's or a guest's. |
| **Lineage** | One CRDT history of a note, identified by a ULID. A new lineage starts from the file text (section 7). |
| **Epoch** | Positive integer, one more for each new lineage of a note on that hub. Informative; lineages compare by id. |
| **Prefix** | BOM + frontmatter block of the stored file: everything before the body ([FORMAT.md](FORMAT.md) section 2). |
| **Raw entry** | The exact text of one top-level frontmatter key: its key line through its last value line, line ending included ([FORMAT.md](FORMAT.md) section 3.4 extent). |
| **Materialize** | Turn a replica into the exact file text (section 4). |

## 2. Topology

- Every session has exactly one hub per note: the holder of the vault. Every sync, awareness and policy message goes through it. The hub checks each guest message (section 5), applies it, and forwards it to the other guests of that note.
- Guests never connect to each other. One choke point keeps permissions enforceable: a guest cannot inject an update the hub refused.
- The hub is the only writer of the note file. Guests never write storage; a guest keeps its unsent updates in its own CRDT cache (section 9).
- Vault structure is not part of live sync: create, move, rename, trash, labels and attachments are storage calls with an expected revision (remote access `rpc`), not CRDT operations. Only the text of an open note is live.
- On one device, the per-note edit lock decides which window holds the editor. By default the other windows of that device stay read-only until one takes the note over. With the option **Edit one note in several windows at once** (off by default) they edit it too, as local guests of the window that holds the lock (2.1).

### 2.1 Local windows

With the option on, the windows of one device (main window, note windows) that show the same note share it live:

- **Host = lock holder.** The window that holds the note's edit lock (`postapad[:p:<profile>]:note-<ID>`) is the note's hub on this device, the only writer of its file. It starts the hub only once a second window shows the note (a note in one window never loads the CRDT stack), and its own editor is bound to an in-process replica, as the host of a live share is.
- **Guests.** Every other window showing the note joins the host as a guest with role `editor` and this device's own identity (one author). A local guest keeps its replica in memory only: the stored hub state of this device belongs to the host. It never writes the note file.
- **Link.** A BroadcastChannel per note, `postapad[:p:<profile>]:note-live-<ID>`. Messages carry the sender's page id; frames carry the receiver's id and a sequence number per sender and receiver. A BroadcastChannel keeps each sender's order; a sequence gap (a receiver that started listening late) makes the guest join again (10.3 Reconnect), which carries what was missed. Frames are not split into parts.
- **Host change.** A host that stops showing the note writes everything (the hub's queue), then lets the lock go. Guests wait for the lock in the Web Locks queue (no polling, no timer, also windows in the back); the first one granted becomes the host: it opens the hub from the stored state merged with its own replica's state when both are of one lineage (changes the old host never persisted are not lost; the others join again and resume) or from the file (new lineage: the others run the fallback, section 8), with its own replica as the host's. What it types while the hub opens goes in as its own edit, merged by lines onto the hub's text (overlap: a `Conflict:` copy). When no other window shows the note any more, the hub stops and the window saves on its own again.
- **Unconfirmed text.** Whatever a guest types is also written, in the same synchronous step, to that page's own pending-mirror entry (`postapad[:p:<profile>]:pending:<page id>:<ID>`, the entry a normal save of that page would use; `base` = the stored rev the guest last saw). While its replica is joined, the guest asks the host `flush`; the host answers after its hub's writes, in link order after the guest's changes. The entry is removed only when the answer is "stored" and nothing was typed since the question. A host that goes away (closed, crashed, handing over) never answers: the entry stays, the replica carries the text to the next host (or the guest hosts it itself and removes the entry once its hub wrote it), and if the guest's page dies too, the normal recovery of a gone page's entries brings the text back rev-checked (never written over newer text).
- **Leaving.** A guest that leaves the note first gets its text confirmed as above (an unconfirmed entry stays for recovery), then says `bye`.
- **One hub per note.** A note shared live with other devices from this window (a live share) is not shared between windows: other windows show it read-only and take it over as with the option off; a window that never joined a host and takes the note over just edits it. While a note is shared between windows, **Share live…** is refused with a short notice ("open in other windows of this device").
- **Holders that do not share.** A window that holds the note's lock without sharing it between windows (the note is shared live from there, or only an inline box of another note edits it, not the main editor) answers every `hello` with `solo`, and an inline holder also says `solo` once when it starts holding. A window that waits to share the note and never joined a host then stops waiting: it shows the note as with the option off (read-only, following what is stored, **Take over editing** and **Show that window**). It asks again (`hello`) once its own lock state changes, and joins whenever a window announces itself with `holder` or `host`. A holder that answered `solo` because of a live share says `holder` when that share ends, so the waiting windows join it without a lock change of their own.
- **Typing during a hub start.** While a hub starts, the holder's editor saves nothing on its own; what is typed is carried into the hub once the editor is bound to it. When that never happens (the hub fails to start, the window stops waiting for a host, or the editor moves to another note first), the editor saves that text itself on the version it was typed on: a newer stored text is merged or kept as a conflict, never overwritten.
- **Window list.** Each window showing the note holds a shared Web Lock `postapad[:p:<profile>]:note-view-<ID>:<main|note>:<page id>`; a query of the held locks lists the windows (a closed or crashed window's lock is gone). The editor toolbar shows "Also open in N other windows" with Show and Close for each; Close on a note window stores and closes it, on the main window it leaves the note.
- Undo is per window (each participant undoes its own changes, section 11); remote changes never land in an IME composition (section 11).
- Not covered in version 1: a sticker editor of a note that is live in its window (host or guest) is read-only; edit it in the note's editor.

## 3. Document model

### 3.1 Root types

One `Y.Doc` per note per lineage. Root types are addressed by name; the names never change.

| Name | Type | Content | Written by |
| --- | --- | --- | --- |
| `body` | `Y.Text` | The exact stored body: everything after the prefix, line endings as stored. Plain text only: no formatting attributes, no embeds. | Everyone (edit access) |
| `fm` | `Y.Map<string>` | Frontmatter key (decoded, as the format reader reports it) → raw entry. Absent key = no such key. Per-key last-writer-wins. | Everyone (edit access) |
| `fm0` | `Y.Map` | `prefix` → the stored prefix the lineage started from (string). | Hub, once, at creation |
| `meta` | `Y.Map` | `v` = `"1"` (model version), `noteId`, `lineage`, `epoch` (decimal string, no leading zero). All values are strings. | Hub, once, at creation |
| `authors` | `Y.Map` | Yjs client id (decimal string) → `{deviceId: string, name: string}`. | Hub only (section 5.3) |

Every value in `fm`, `fm0` and `meta` is a string, so Yjs and yrs agree on the encoding of every value.

### 3.2 Creating a lineage

Only the hub creates content. Guests start from an empty doc and sync (section 10.3); they never insert the initial text themselves (that would duplicate it).

The hub creates a lineage from the stored file `F` in **one transaction** with its own client id, in this order (the order fixes the client clocks, which the shared corpus relies on):

1. `meta`: set `v`, `noteId`, `lineage`, `epoch`.
2. `fm0`: set `prefix` = the prefix of `F` (section 4.1).
3. `fm`: set every raw entry of that prefix, in file order. A prefix without a frontmatter block, or with a block the format reader rejects (invalid YAML, duplicate keys), sets nothing.
4. `body`: insert the body of `F` at 0 (nothing when it is empty).

Afterwards `materialize(doc) === F` (asserted by the hub).

### 3.3 Who changes what

- Typing, commands, AI accepts and full-mode edits change `body` as local transactions.
- Metadata actions (title, topics, colour, `updated` stamp, pin, ...) compute the new file text with the normal frontmatter edit of `packages/core` (`updateMetadata`) on the materialized text, then hand the new prefix to `setPrefix` (section 4.4), which turns it into per-key sets and deletes. A prefix that cannot be expressed per key is refused (`setPrefix` returns `false`), and the action is not applied.
- The `updated` stamp is written by the hub when it saves, not by guests.

## 4. Materialization

### 4.1 Split and join

- `splitPrefix(F)`: the body is what the format reader's split gives after the frontmatter block (after the BOM when there is none); the prefix is the rest. A closing `---` at the end of the file without a line break gives an empty body.
- `joinNote(prefix, body)`: `prefix` when `body` is empty; otherwise `editorPrefix(prefix) + body`, where `editorPrefix` adds the prefix's first line ending when the prefix is non-empty, does not end with CR or LF, and has a line ending somewhere (a closing `---` without a line break). So a non-empty body never joins the closing delimiter line, exactly as a normal save does.
- `materialize(doc) = joinNote(materializePrefix(fm0.prefix, fm), body.toString())`.

Property: after sync, `materialize` is identical on every replica and equals the file the hub writes.

### 4.2 Raw entries

A raw entry for key `k` is valid when it ends with a line ending (CR, LF or CRLF) and `"---\n" + raw + "---\n"` reads as a valid frontmatter block with exactly one entry, whose key is `k` and whose extent is all of `raw`. Hubs refuse guest updates with an invalid raw entry (section 5.4). `materializePrefix` itself is total: a raw entry without a final line ending gets the start prefix's first line ending appended.

### 4.3 `materializePrefix(prefix0, fm)`

1. Read `prefix0` with the format reader.
   - **Invalid block** (invalid YAML or duplicate keys): the result is `prefix0`; `fm` is ignored.
   - **No block**: when `fm` is empty the result is `prefix0` (`""` or the BOM). Otherwise the result is `prefix0 + "---" + eol + raws + "---" + eol`, with the keys in the **new-key order** below and `eol` = the line ending of the first raw entry in that order (LF if it has none).
   - **Valid block**: continue.
2. Cut `prefix0` into: the head (BOM + opening delimiter line), then alternating gaps and entries (a gap is the text between two entries: comment lines, blank lines; it may be empty), then the tail (the text after the last entry, including trailing comments and the closing delimiter line).
3. For each entry of `prefix0`: if `fm` has its key, the entry's text becomes `fm[key]`; if not, the entry is removed. Gaps stay.
4. New keys (in `fm`, not in `prefix0`) are inserted one at a time in **new-key order**: known keys ([FORMAT.md](FORMAT.md) section 3.3) in canonical order first, then the other keys by UTF-16 code unit order.
   - A known key goes right after the closest key before it in canonical order that is present in the list (including keys inserted earlier); if there is none, at the top (right after the head, before the first gap).
   - Another key goes right after the last entry in the list; if there is none, at the top.
5. Result: head + the list + tail.

These rules are the frontmatter edit rules of [FORMAT.md](FORMAT.md) section 3.4 (replace in place, remove only the key's lines, insert after the closest preceding present key), so a prefix computed with `updateMetadata` is reproduced exactly. The order of a map's keys is never used: Yjs and yrs may iterate maps differently.

### 4.4 Prefix → keys (`fmForPrefix`, `setPrefix`)

Given the start prefix `prefix0` and a wanted prefix `P`:

- If `prefix0` has an invalid block: only `P === prefix0` is accepted (no keys).
- If `P` has an invalid block: refused.
- Otherwise the candidate map is the raw entries of `P` (empty without a block). It is accepted only if `materializePrefix(prefix0, candidate) === P`.

Anything else (a changed BOM, reordered keys, edited comments, a key inserted elsewhere than the rules put it) cannot be expressed per key. In a session the editor never offers such an edit (the prefix is locked); outside a session such a file change starts a new lineage (section 6).

Known limit: a keep-chomping block scalar (`|+`, `>+`) owns the blank lines after its extent. A new key inserted right after such an entry would move those lines. The core edit's safety net refuses such edits, so writers never produce them; the hub's per-key round-trip check does not detect them.

## 5. Hub processing

### 5.1 Order

Per note, the hub keeps **one queue**. Frames are processed one at a time in arrival order per connection: check (5.2–5.4) → apply to the hub's doc → forward to the other subscribers → append to the persisted state (section 9). The file write is coalesced (the latest materialization is written with the note's expected revision; a revision conflict means an external edit: read the file, rebase (section 6), write again). An external change that arrives while the hub has a change the file does not have yet never overwrites it: the hub writes its change first; after a revision conflict it merges the two by lines (section 8) and keeps the external text as a `Conflict:` copy when they overlap. No step waits for a timer.

### 5.2 Policy and role

Before applying anything from a guest, the hub checks the guest's role for the vault and the note's policy (section 10.5). A guest with read access may send `subscribe`, sync step 1 and awareness; a step 2 or update with content is refused (`role-viewer`, `policy-view`, `policy-blocked`, `policy-exclusive`). A role change of a connected guest (a server owner edits a member) applies to its next message; when the `exclusive` editor loses write access the hub picks the next editor, and every subscriber gets a new `state`.

Each step 2 or update a guest sends is handled in this order; the first two steps never copy the hub's document:

1. **Count** it against the connection's rate window, whatever happens to it afterwards; over the limit it is refused (`rate-limited`).
2. **Size** and **policy**: over the size limit it is refused (`too-large`). A guest without write access gets the policy refusal for an `update` message without the hub decoding it. Its step 2 (it answers the hub's step 1 on every join) is decoded, never applied: it is accepted and ignored only when it brings nothing the hub lacks (no struct beyond the hub's state vector, and every deletion already deleted in the hub); otherwise it gets the policy refusal too. Neither path copies the hub's document.
3. Only then the update checks of 5.4 (decode, probe copy, identity).

So a forged or flooding read-only guest costs the hub at most one decode of its own bytes per counted frame. A re-sent update from a guest that has lost write access is refused like any other; the guest resyncs (10.3).

### 5.3 Identity

- The hub binds every Yjs client id to the connection that first used it (in an update or in awareness). Another connection using a bound id is refused (`client-id-taken`); that guest starts a new replica with a new client id.
- The first time the hub applies an update of a client id, it writes `authors[clientId] = {deviceId, name}` from the authenticated identity (never from the guest), in its own transaction. An existing stamp is never replaced.
- Awareness states are rewritten by the hub: `user` is replaced with the authenticated identity before forwarding.

### 5.4 Update checks

After the rate, size and policy steps of 5.2, a guest update is applied to a probe copy of the hub's doc first. An update that changes nothing (a re-sent one) is accepted and ignored. Otherwise it is refused, and the hub's doc is not touched, when any of these holds:

| Reason | Rule |
| --- | --- |
| `malformed` | The bytes do not decode as a v1 update, or hold a nested type, subdocument or JSON item, a struct of length zero, a client with two entries, an item naming a unit of its own client at or after its own clock, a client id or `Any` integer past 53 bits (or an integer longer than 10 bytes), a struct ending past clock 2^31 − 1, or any other number (a deleted range's end included) past 32 bits. |
| `incomplete` | After applying, the probe has pending structs or a pending delete set: the update depends on changes the hub does not have. The guest resyncs (section 10.3). |
| `hub-only` | The update creates or changes any root type other than `body` and `fm`, or changes `fm0`, `meta` or `authors`. |
| `invalid-content` | The body would contain formatting attributes, embeds or anything that is not plain text. |
| `split-character` | The update splits a UTF-16 surrogate pair or a CRLF line break. A pair is split when the body has more lone surrogates than before, or more U+FFFD than before plus the U+FFFD characters the update's own inserted strings contain, or when an item or a deletion names a position inside a pair explicitly (an origin on a high surrogate, a right origin on a low surrogate, a deletion that starts on a low or ends on a high surrogate), or when the hub already holds the first part of a string item and the rest would start on a low surrogate. (Yjs replaces the halves of a split pair with U+FFFD; yrs cannot represent the halves and keeps the whole pair on one side of the split, so a yrs hub finds the split from the explicit references before it integrates anything. Both results diverge from the other engine, so neither may reach the file.) A line break is split when an item names a CR as its origin and the LF right after it (live in the hub's body, or in the same string of the update) as its right origin. Inserts that land between a CR and an LF only through concurrent edits name no such pair and are accepted. |
| `invalid-frontmatter` | A changed `fm` value is not a string or not a valid raw entry for its key (4.2), the start prefix has an invalid block and `fm` changed, or the materialized prefix does not read back per key to exactly the probe's `fm` (4.4). |

Additional hub limits (configurable): a single update ≤ 1 MiB, a doc ≤ 8 MiB encoded, a per-connection update rate, at most 8 participants per note. Exceeding them gives `too-large`, `rate-limited` or `full`.

Before the probe, the hub also bounds the ids an update names outside itself (origins, right origins and the ends of deleted ranges): at most 65,536 distinct ids, and for each client, the ids named in it times (the structs the hub holds for that client plus those ids) summed over clients at most 2^27. The structs a client holds are counted by one rule, not by a CRDT library's own block layout (Yjs and yrs do not always merge blocks alike): reading the hub's state as it is encoded, a unit continues the run of the unit before it (same client, previous clock) when both are GC, or both are items of the same mergeable content (deleted, JSON, string, `Any`), its origin is that unit, its right origin is the same, and no other item names that unit as its origin; the count is the number of runs. Over either limit the update is refused as `malformed`. The hub resolves each id with a binary search over an index of its body built once per update, so the count costs little; when the body cannot be indexed (content other than text, which these checks never let in) the update is refused rather than resolved id by id. The second limit bounds the splits of struct lists, which copy them. A note opened from its file is a few structs, so ordinary edits stay far below both limits at any size up to the 8 MiB cap. The PWA host's own editor is exempt.

The binding must never produce a split: every change it sends starts and ends on a code point boundary and never between CR and LF. The hub check is the safety net for forged or buggy clients.

## 6. External rebase

When the note file changes outside the session (file watcher, git pull, another app, the command line) or the offline fallback produced a merged text, the replica is rebased onto the new text `F` in **one transaction** with origin `external` (or `local` for the fallback, section 8).

### 6.1 Plan

With `prefix0`, `fm` and `body` of the replica:

1. If `materialize === F`: nothing to do (`same`). This also swallows the echo of the hub's own write.
2. Split `F` into `P` and `B` (4.1). If `joinNote(materializePrefix(prefix0, fm), B) === F`: only the body changes.
3. If `prefix0` has an invalid block: `new-lineage`.
4. If `P` has an invalid block: `new-lineage`. Otherwise let `next` be the raw entries of `P`; if `joinNote(materializePrefix(prefix0, next), B) === F`: set `fm` to `next` (only keys whose raw differs are set, missing keys deleted) and change the body.
5. Otherwise: `new-lineage` (nothing is changed; the hub starts a new lineage from `F`, section 7.3).

After an applied rebase `materialize === F` (asserted).

### 6.2 Body changes

The body change is a **line diff** of the old body against `B`, applied as whole-line replacements: each changed run of lines (lines keep their own endings) is one delete plus one insert at a line start. Boundaries are always line starts, so a change never splits a `\r\n` or a surrogate pair. Any line diff gives the same materialized text; implementations should produce minimal hunks so that concurrent guest edits on untouched lines stay where they are. (The TypeScript implementation uses the core line diff, the same one the history view uses.)

## 7. Lineages

### 7.1 Identity

`meta.lineage` is a ULID minted by the hub. `meta.epoch` is the previous epoch of the note on that hub plus one, or 1 when the hub knows none. Lineages compare by id only; the epoch is for display and diagnostics.

### 7.2 Joining

| Guest's local state | Decision |
| --- | --- |
| None for this note | `fresh`: empty doc, sync from the hub. |
| Same lineage id | `same`: exchange state vectors; the CRDT merges whatever both sides did offline. Re-sent updates are no-ops. |
| Different lineage id | `changed`: the offline fallback (section 8), then continue on the hub's lineage. |

### 7.3 New lineages

The hub starts a new lineage (new id, epoch + 1) and announces it (`lineage-changed`, section 10.2) when:

- no CRDT state exists for the note (first session, or the cache was deleted);
- an external change cannot be expressed in the current lineage (6.1 step 5);
- after `materialize` disagrees with the file the hub just wrote (a bug; the file wins);
- **compaction**: at the end of a session (no subscribers left), when the encoded state is larger than 4 × the UTF-8 size of the materialized file **and** larger than 256 KiB.

### 7.4 The fallback base

A guest keeps, per note, the **base**: the materialized text at the last point it knew it had nothing the hub lacked:

- right after a fresh join;
- after a sync round in which the hub's state vector (its step 1) covers every client clock of the guest's own state vector (`isCaughtUp`) once the hub's step 2 is applied;
- when a `lineage-changed` frame carries a state vector that covers the guest's state: the guest has nothing to carry over and simply joins the new lineage.

## 8. Offline fallback

When a guest's lineage is gone (`changed`):

1. `local` = the guest's materialized text, `base` = its fallback base (7.4), `remote` = the hub's text on the new lineage (after a fresh join).
2. If `local === base` or `local === remote`: nothing to carry over.
3. Otherwise a **line three-way merge** (`diff3Merge` in `packages/core`, shared with git sync): lines keep their exact endings; overlapping different changes are a conflict, never conflict markers.
4. A clean merge whose note id differs from the hub's is a conflict (`frontmatter`).
5. A clean merge is applied to the guest's new replica as one `local` rebase (6.1). If it cannot be expressed on the new lineage, it is a conflict.
6. A conflict keeps the guest's text as a **`Conflict:` copy** in the guest's own vault (a guest without a vault is offered "Save my version" as a download or copy), shown with the usual side-by-side diff. The note itself shows the hub's text.

The same path handles a refused update (section 5): the guest discards its replica, joins fresh, and keeps its text as a `Conflict:` copy when it differs from the hub's.

## 9. Persistence

CRDT state is a cache: derived, device-local, never inside the vault, safe to delete.

| Where | Path / store | Key |
| --- | --- | --- |
| Desktop (sidecar hub, desktop guest) | `<userData>/ydocs/<vaultId>/<noteId>.<lineage>.bin` | Vault id of the vault (for a guest: the hub's vault id) |
| Browser | IndexedDB database `postapad-ydocs`, per profile | `[hubVaultId, noteId]` |
| `postapad-server` | `<data>/state/<vaultId>/ydocs/<noteId>.<lineage>.bin` | |

- A stored state is `Y.encodeStateAsUpdate(doc)` (v1). A guest record also holds the lineage, epoch, the hub id and the fallback base text.
- The hub writes its state after applying updates, in queue order. Losing it costs only a new lineage.
- A hub's state also holds the text the hub knew to be on disk and whether it has a change the file lacks. It is written after applying updates and after each file write, in queue order. Before each file write starts, the state is written with the text of that write; when the hub is reopened and the file equals it, that text is the stored disk text (the write landed, the state after it did not). The write waits for that state to be stored (no timer decides the order); a state that cannot be stored (the store reports an error) does not hold the write back, and a reopen then settles as above. Losing it costs only a new lineage, but a state that is **ahead of the file never loses text**: when a hub is reopened, a state that differs from both its stored disk text and the file is settled like section 8 (base = the stored disk text, local = the state's text, remote = the file). Only the state is ahead: the hub stays dirty and writes it. Clean merge: the merged text is written. Overlap: the state's text is kept as a `Conflict:` copy in the hub's vault and the file wins; if the copy cannot be stored the note is not opened.
- When a write meets a revision conflict that overlaps and the other text cannot be kept as a `Conflict:` copy, the hub does not write over it: it stays dirty with the disk text it had before, the note's session ends, and the next open finds the overlap again.
- Note ids and lineage ids are ULIDs; a file name is built only from them (no user text in paths).

## 10. Wire protocol

### 10.1 Channels

Live sync runs on the encrypted session layer of the transport (every link carries end-to-end encrypted frames; relays and proxies never see note text). It adds three channels, each an ordered, reliable stream of frames:

| Channel | Encoding | Content |
| --- | --- | --- |
| `sync` | Binary (lib0) | Subscriptions and y-protocols sync messages, per note |
| `awareness` | Binary (lib0) | y-protocols awareness per note |
| `policy` | JSON (UTF-8) | Session mode, per-note blocks, exclusive handover |

Messages are idempotent: a re-sent update is a no-op, so the transport may resend after a reconnect.

**Parts.** A session channel carries messages of a bounded size ([SESSION.md](SESSION.md) section 3), and a frame (a whole note in a sync step 2) can be larger. On a device session every frame of these three channels is sent as one or more channel messages, each `u8 more` followed by up to 4,000 bytes of the frame: `more` is 1 when another part of the same frame follows, 0 on its last part. The receiver appends parts until a part with `more = 0` and then handles the frame. Channels are ordered and reliable, so parts of one frame never interleave with another frame of the same channel. A part with any other first byte, or a frame over the hub's update limit (5.4) plus 64 KiB, is dropped together with the parts before it.

### 10.2 `sync` frames

lib0 encoding: `varUint` is the unsigned LEB128 integer, `varString` a `varUint` UTF-8 byte length followed by the bytes. Every frame is `varUint kind`, `varString noteId`, then:

| kind | Name | Direction | Payload |
| --- | --- | --- | --- |
| 0 | `subscribe` | guest → hub | `varString lineage` (`""` = no local state), `varUint epoch` (0 = none) |
| 1 | `subscribed` | hub → guest | `varString lineage`, `varUint epoch`, `varUint access` (0 = read, 1 = edit) |
| 2 | `unsubscribe` | guest → hub | — |
| 3 | `y` | both | One y-protocols sync message, unchanged: `varUint type` (0 = step 1, 1 = step 2, 2 = update) + `varUint8Array` payload |
| 4 | `refused` | hub → guest | `varString reason` (section 10.6) |
| 5 | `lineage-changed` | hub → guest | `varString lineage`, `varUint epoch`, `varUint8Array` state vector of the old lineage's final hub state |

Unknown kinds are ignored by guests and refused (`malformed`) by hubs. Golden bytes: `fixtures/sync/frames.json`.

### 10.3 Sequences

**Join.**
1. Guest → `subscribe{lineage, epoch}` (empty lineage for a fresh join).
2. Hub: if the guest named a lineage that is not current → `lineage-changed{current}`; the guest runs the fallback (section 8) and subscribes again with an empty lineage.
3. Hub → `subscribed{lineage, epoch, access}`, then `y` step 1 (hub state vector).
4. Guest → `y` step 1 (its state vector; empty for a fresh join) and `y` step 2 answering the hub's step 1. Hub → `y` step 2 answering the guest's step 1.
5. Both sides are now live; the guest refreshes its fallback base if it is caught up (7.4).

**Live.** Each local transaction becomes one `y` update. The hub checks and applies it (section 5), then forwards the same bytes to the other subscribers of the note. An `external` rebase on the hub is sent as an update like any other.

**Reconnect.** After the link resumes, the guest repeats the join with its current lineage; step 4 carries everything either side missed.

**Lineage change mid-session.** The hub sends `lineage-changed` to every subscriber after forwarding all updates of the old lineage. Each guest compares the carried state vector with its own: if caught up it joins the new lineage fresh; otherwise it runs the fallback.

**Refusal.** On `refused` a guest stops sending updates for that note, discards its replica, subscribes fresh, and keeps its text per section 8. For `incomplete` it only re-runs the join (no data is at risk). For `rate-limited` it keeps its replica and re-runs the join after a pause (1 s, doubling up to 8 s while the refusals repeat): nothing of the refused message was applied, and the join sends what the hub lacks.

**Leave.** `unsubscribe`, or the session ends. The hub drops the guest's awareness state.

### 10.4 `awareness` frames

`varString noteId` followed by one y-protocols awareness update (`encodeAwarenessUpdate`). State shape: `{user: {deviceId, name, color}, cursor: {anchor, head} | null, typing: boolean}`; `anchor` and `head` are Yjs relative positions (JSON form) in `body`. The hub replaces `user` (5.3) and forwards. Awareness times out after 30 s without renewal (y-protocols default). Awareness never touches the document. A client sends at most one awareness update per 50 ms, the latest state, and its leave at once. The hub counts awareness messages per connection and rate window apart from updates and step 1 requests; one over its limit is dropped, not refused (the next state replaces it), so presence never resets a replica.

**Author colours.** `user.color` is a slot name `author-1` .. `author-8`, never CSS; the hub forwards it as sent and a receiver ignores any other value and uses the slot of the device id instead (FNV-1a 32-bit hash of the id, modulo 8, plus 1). A device joining a session picks the first free slot from its own, so colours in one session differ while fewer than 9 devices are present; when two devices pick the same slot at the same moment, the one with the larger device id moves to the next free slot. The slot is the colour of the person's caret, selection, participant chip and, in the history dialog, the author chip: the slot's three tokens are `--author-<n>` (caret, outline; >= 3:1 on every surface), `--author-<n>-fg` (text on a fill of it; >= 4.5:1) and `--author-<n>-soft` (selection tint; the normal text colour on it is >= 4.5:1), defined for light, dark and both high-contrast themes in `apps/web/src/styles/tokens-author.css` and checked by `npm run contrast:check`. A `.author-<n>` class sets `--a`, `--a-fg` and `--a-soft` for the element.

### 10.5 `policy` messages

JSON objects with a `t` field. Session modes: `co-edit` (everyone with edit access edits live), `exclusive` (one editor at a time, others read live), `view` (only the owner edits). Server policy wins over a client's request; clients always show the effective state the hub sends.

| `t` | Direction | Fields | Meaning |
| --- | --- | --- | --- |
| `state` | hub → guest | `noteId`, `mode`, `blocked` (bool), `access` (`"edit"`/`"read"`), `editor` (device id or `null`) | Effective policy for the note; sent after `subscribed` and on every change. |
| `set-mode` | owner → hub | `mode` | Change the session mode. |
| `block` | owner → hub | `noteId`, `blocked` | "Block others' edits": updates from non-owners for that note are refused (`policy-blocked`) and guests switch to read-only. |
| `takeover-request` | guest → hub | `noteId`, `requestId` | In `exclusive` mode: ask the current editor for the note. `requestId` is chosen by the requester (random, unique per request). |
| `takeover-ask` | hub → editor | `noteId`, `requestId`, `from` (`{deviceId, name}`) | Forwarded request. |
| `takeover-answer` | editor → hub | `noteId`, `requestId`, `accept` (bool) | The editor's choice. |
| `takeover-result` | hub → requester | `noteId`, `requestId`, `granted` (bool) | Outcome; on `true` the hub sends a new `state` to everyone. |
| `takeover-cancel` | guest → hub | `noteId`, `requestId` | Withdraw a pending request. |
| `takeover-withdrawn` | hub → editor | `noteId`, `requestId` | A request this editor was asked (`takeover-ask`) is no longer open and needs no answer. |
| `error` | hub → guest | `noteId` (the note the request named; `null` for `set-mode`), `request` (the `t` it answers), `reason` | A policy request was not allowed: `not-owner` (`set-mode`, `block`), `unknown-note` (the requester is not subscribed to the note), `not-exclusive` (a `takeover-request` outside `exclusive` mode), `role-viewer` (a `takeover-request` from a guest without edit access). |
| `share` | host → guest | `noteId`, `hub` (the host's vault id), `title`, `mode` | Live share runtime: the host invites this device to the live note. The guest subscribes (10.3) if its user joins; nothing happens otherwise. |
| `unshare` | host → guest | `noteId` | Live share runtime: the host stopped sharing the note. The guest keeps what it has and stops sending. |

In `exclusive` mode only the editor writes, the owner included. When the mode is set or no editor is left, the hub picks one among the subscribers with edit access: the owner if one is subscribed, else the earliest connection. The editor role is released by `unsubscribe` or when its session ends, and the hub picks the next editor the same way and sends a new `state` to everyone. The hub (not the runtime around it) runs the handover:

- **The holder decides.** A `takeover-request` is forwarded to the current editor as `takeover-ask`; the editor role moves only on that editor's `takeover-answer` with `accept: true`. An answer from anyone else, or to a request that is no longer open, changes nothing. A requester that already is the editor is granted at once.
- **One open request per device and note.** A newer request from the same device (any of its connections) replaces the older one, which is answered `takeover-result` with `granted: false` before the new one is asked. A re-sent request (same connection, same `requestId`) changes nothing.
- **Outcome.** On accept: `takeover-result` (`granted: true`) to the requester, then the new `state` to every subscriber, then every other open request is asked again of the new editor. On decline: `takeover-result` (`granted: false`) to the requester only.
- **Changes around a request.** When the editor changes for another reason (it leaves, loses edit access), open requests are asked of the new editor, and one whose requester became the editor is answered `granted: true` (after the new `state`). Leaving `exclusive` mode, the requester losing edit access, or a new lineage (7.3) answers the request `granted: false`. `takeover-cancel`, or the requester's `unsubscribe` or disconnect, removes it without an answer to the requester.
- **The asked editor is told.** Whenever an open request ends, or is put to another editor, without the answer of the editor it was last put to, that editor (when it is still subscribed) gets `takeover-withdrawn` right after the requester's `takeover-result` (if any) and before the request is asked of the next editor. So an editor never shows a question nobody waits for.
- **No timeout.** A request stays open until one of the above happens; the hub never reads a clock, and nothing is granted or refused because time passed. A requester that stops waiting sends `takeover-cancel`.

`set-mode` and `block` are handled by the runtime around the hub: it checks that the sender is an owner (else `error` `not-owner`), keeps the setting and calls the hub. `share` and `unshare` never reach a hub. In a live share the host's own editor is a participant like any other (role `owner`), connected to the hub inside the host.

Per-note blocks are stored by the hub outside the vault (a live share: in memory for the session; a server: `<data>/state/<vaultId>/policy.json`), never in the note file.

### 10.6 Refusal reasons

`malformed`, `incomplete`, `hub-only`, `invalid-content`, `split-character` (a split surrogate pair or CRLF line break), `invalid-frontmatter` (section 5.4); `role-viewer`, `policy-view`, `policy-blocked`, `policy-exclusive` (5.2); `client-id-taken` (5.3); `too-large`, `rate-limited`, `full` (5.4); `unknown-note`.

## 11. Editor binding rules

For implementations that bind an editor to `body` (the web app's CodeMirror binding):

- **Positions.** The editor keeps line endings out of its line model; a body index is the editor position plus the extra code units of the stored line endings before it (a CRLF counts 2, CR and LF count 1). The map is maintained incrementally.
- **Local → Y.** One Y transaction (origin `local`) per editor transaction, with the exact line-ending bytes the editor assigned, including endings that changed outside the edited range. Every change starts and ends on a code point boundary and never between CR and LF.
- **Y → editor.** A remote change is applied as **whole-line exact replacements**: the changed span is widened to lines that start a line both before and after the change, and those lines are replaced with their exact stored text, outside the undo history and marked remote (no save, no `updated` stamp on guests). This keeps the editor text equal to `body` even when a concurrent insert lands between CR and LF or after a lone CR.
- **IME.** While a composition is active, incoming sync and awareness frames for the note (and any other change to the replica, such as a rebase) are queued and applied in order once it has ended and the editor has read the committed text; the composing range is never rewritten. Local composition steps are sent as they happen. The web editor also holds incoming frames while a full-mode table cell is being edited, and releases them when the cell loses focus.
- **Undo.** A `Y.UndoManager` over `body` and `fm`, tracking only the `local` origin (undo never reverts a co-editor). Grouping never depends on wall-clock time: the capture timeout is infinite, so the manager never closes a step by itself, and the binding calls `stopCapturing()` exactly where a new step begins. A run of typing or of deleting that continues where the previous one ended is one step; anything else (paste, Enter, a command, a metadata action) is a step of its own; after an undo or redo the next change starts a new step. While a session is bound the editor's own history is off. After an undo or redo the selection goes back to where it was before that step.
- **Presence.** Awareness frames go through the same queue as sync frames. Remote carets and selections are editor decorations only: they never change the text, the local selection or the history. They are drawn from the peer's relative positions resolved against the local replica, and rebuilt after every text or selection change. While the local user composes (or a full-mode table cell is being edited) the decoration set is not replaced; it is rebuilt when the queue is released. A participant that composes publishes `typing: true`, and others hide its caret and selection until it publishes `typing: false`.
- **Prefix.** The locked prefix shown above the body is `materializePrefix`; a remote `fm` change replaces it in place. Metadata actions go through `setPrefix` (4.4).
- **Binding a host's editor.** A window that starts hosting (a live share, or the windows of one device) stops saving the note first and binds its editor to its replica only once the hub is open. What was typed in between goes into the replica as an edit of this participant before the bind, as the difference between the editor's text and the stored text the editor was loaded or saved as (never the file as it is now: an outside change the editor has not reloaded is the hub's text, not typed here), merged by lines (section 8). An overlap is kept as a `Conflict:` copy; the outside change stays in the note.
- **Read-only.** When the hub's policy gives read access, the editor becomes read-only; remote updates still apply.

## 12. Interoperability notes

- Yjs 13.6.x (v14 is not used until its v1 update compatibility with yrs is confirmed). yrs 0.26.0 is the newest release that builds on the pinned Rust toolchain; later releases need a newer toolchain.
- yrs: create docs with `OffsetKind::Utf16`, GC on; use the crate's `sync` feature for sync and awareness messages.
- Both engines resolve concurrent inserts at the same position and concurrent sets of the same map key identically; the corpus checks convergence, not which side wins.

## 13. Shared corpus

`fixtures/sync/` holds language-neutral cases that every implementation runs: materialization and prefix rules, external rebase plans, the fallback merge, multi-replica scenarios (including forged updates the hub must refuse), and golden `sync` frame bytes. See [fixtures/sync/README.md](../fixtures/sync/README.md).
