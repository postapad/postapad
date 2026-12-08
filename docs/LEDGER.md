# Postapad history ledger (format version 1)

The history ledger makes the revision history of a vault **tamper-evident**. It is an append-only, hash-chained log of revision events, one per device per vault, off by default (setting "Tamper-evident history"; it needs the `revisions` storage capability, [STORAGE.md](STORAGE.md)).

This document is the contract. Every implementation (the TypeScript core in the app, the Rust core behind `postapad ledger verify`) follows it and passes the shared vectors in [`fixtures/ledger/`](../fixtures/ledger/) (section 7).

## 1. What it proves, and what it does not

On one device, a later reader can check that the recorded history of revisions was not edited, reordered, or silently shortened **after it was recorded**, relative to the newest head that was copied out of the device (a receipt) or anchored somewhere else (section 5).

Limits, stated plainly in the app:

- Without a copy of the head outside the device, a person with full access to the device can rewrite the whole ledger, or cut off its end, together with the revisions; the result verifies as intact. The vectors `limit-edited-last-line` and `limit-truncated-tail` show this.
- The times in the ledger come from the device clock and prove nothing; the order is the sequence number.
- The ledger records revisions, not every keystroke. Text typed since the last revision is reported as "unsnapshotted edits", never as tampering.
- The ledger proves integrity, not authorship. A key id column is reserved for signed device keys later (3.2).

## 2. Terms

| Term | Meaning |
| --- | --- |
| Ledger | One file (or store) of lines, one per entry, written by one device for one vault. |
| Ledger id | A ULID chosen when the ledger is created. It names the ledger in file names, receipts and the genesis line. |
| Entry | One line. Its number is `seq`, from 0, contiguous. |
| Entry hash | SHA-256 of the line's bytes without its LF, as 64 lowercase hex digits. |
| Head | `(seq, entryHash)` of the last entry. |
| Content entry | An entry of kind `save`, `before-restore`, `restore` or `backfill`: it records one revision and the hash of its text. |
| Receipt / anchor | A copy of a head kept outside the device (section 5). |

## 3. Line format

```
PL1 <seq> <atMs> <kind> <noteId|-> <revId|-> <contentSha256|-> <author|-> <prevHash>
```

### 3.1 File and bytes

- A ledger is a sequence of lines. Every line, including the last, ends with one LF (`0x0A`). There is no header, no BOM, no blank line and no CR.
- A line holds only printable ASCII (`0x20`–`0x7E`). Fields are separated by exactly one space; there is no leading or trailing space.
- An empty file is not a valid ledger (a ledger always starts with its genesis line). A file whose last byte is not LF ends inside a line (a torn write or a cut).

### 3.2 Fields

There are exactly nine fields. `-` means "no value" and is only allowed where the table says so.

| # | Field | Pattern | Notes |
| --- | --- | --- | --- |
| 0 | version | `PL1` | Format version (3.5). |
| 1 | `seq` | `0` or `[1-9][0-9]*`, at most 2^53 − 1 | Equals the line's index (0-based). |
| 2 | `atMs` | as `seq` | Milliseconds since the Unix epoch, from the writer's clock. Never used for order. |
| 3 | `kind` | `genesis`, `save`, `before-restore`, `restore`, `backfill`, `prune`, `purge` | Section 4.3. |
| 4 | `noteId` | ULID, upper case: `[0-7][0-9A-HJKMNP-TV-Z]{25}` | The ledger id in a `genesis` line. Never `-`. |
| 5 | `revId` | `[A-Za-z0-9._-]{1,64}`, not exactly `-` | The revision id within the note. `-` for `genesis` and `purge`. |
| 6 | `contentSha256` | `[0-9a-f]{64}` | SHA-256 of the revision's text (3.4). `-` for `genesis` and `purge`. |
| 7 | `author` | `-` or `[A-Za-z0-9._:-]{1,128}` | Reserved for the id of a signed device key. Writers of this version write `-`, except `late` on the `prune` and `purge` lines of a catch-up (4.5); readers accept any value of the pattern and interpret only `late` there (6.2). |
| 8 | `prevHash` | `[0-9a-f]{64}` | The entry hash of `seq − 1`; 64 zeros for `seq` 0. |

Numbers are canonical decimal: no sign, no leading zero, no exponent. Hex is lowercase. A value in any other spelling is a syntax error, not a variant: there is exactly one valid spelling of every entry.

Per kind:

| `kind` | `noteId` | `revId` | `contentSha256` |
| --- | --- | --- | --- |
| `genesis` | the ledger id | `-` | `-` |
| `save`, `before-restore`, `restore`, `backfill`, `prune` | the note | the revision | hash of the revision's text |
| `purge` | the note | `-` | `-` |

### 3.3 Genesis, entry hash and head

- Line 0 is the only `genesis` line: `PL1 0 <atMs> genesis <ledgerId> - - - 0000…0000` (64 zeros).
- **entryHash** of a line = SHA-256 of the line's bytes **without** the final LF, written as 64 lowercase hex digits.
- Each line's `prevHash` is the entry hash of the line before it. Changing any byte of a line changes its entry hash and so breaks the next line.
- The **head** is `(seq, entryHash)` of the last line.

### 3.4 Hash input canonicalisation

The ledger hashes two things, and both are fixed byte strings, so no canonicalisation step (no JSON, no Unicode normalisation) is needed and every language computes the same hash:

1. **Entry hash**: the line's ASCII bytes as written (3.3). Because every field has one spelling (3.2), a reader recomputes the hash from the bytes it read, never from re-serialised values.
2. **Content hash**: the revision's text exactly as stored, as UTF-8 bytes. A BOM, CR, CRLF, a missing final newline and the Unicode form (NFC or NFD) are all part of the bytes; nothing is trimmed or normalised. A backend that keeps texts as JavaScript strings encodes them with the standard UTF-8 encoder (a lone surrogate becomes U+FFFD, as in any UTF-8 file of the note).

### 3.5 Versions

The first field names the format version. A reader of version 1 that meets a line whose first field is `PL` followed by another number (for example `PL2`) stops there and reports `unsupported-version` (6.1): the lines before it are verified, and nothing after it is called tampering. Any other first field is a syntax error. A future version keeps the prefix scheme and the rule that a line's entry hash is the SHA-256 of its bytes.

## 4. Events

### 4.1 One chain per device per vault

- Each device keeps its own ledger for each vault it opens with the setting on. Two devices never append to the same ledger, so syncing a folder vault never merges or conflicts ledger files.
- The device remembers its ledger id per vault in its own settings (not in the vault). A device that finds no remembered ledger id starts a new ledger with a new id; it never continues another device's file.
- A ledger never contains entries for another vault.
- In a folder vault synced between devices, the revisions are shared but each device records only the revision events it performed itself, so `.postapad/ledger/` may hold several ledgers. They are verified together (6.6).

### 4.2 Storage

- Browser vault: the store `ledger` in the revisions database, one record per line (`seq` as key, the line as text).
- Folder vault: `.postapad/ledger/<ledgerId>.ledger`, the lines exactly as in section 3. The folder is part of the vault's own data; no operation of the app (including `purge`) removes it.
- An entry is appended in the same transaction or write step as the revision change it records. If the append fails, the revision change fails too: nothing is recorded half. In a folder vault the lines are written first, then the revision index that lists the new revision; if the index write fails, the lines are cut back. A crash between the two shows as `revision-missing`, never as a silent gap.
- A ledger file whose only defect is an incomplete last line (a crash in the middle of an append) is cut back to the end of its last complete line when the device opens it for appending, so that later saves work. The cut is logged without any content. A receipt or head file taken after the cut-off line still shows it (`anchor-not-reached`).
- The ledger is never rewritten in place. Turning the setting off stops appending; it does not delete the ledger.

### 4.3 Which events make which lines

| Storage event | Lines appended, in this order |
| --- | --- |
| `saveRevision` creates a revision (`auto` or `manual`) | `save` for the new revision, then one `prune` per revision the same call pruned |
| `restoreRevision` | `before-restore` (only when a before-restore revision was created), `restore` for the new revision, then one `prune` per pruned revision |
| A revision removed by retention | one `prune` line with the removed revision's id and the hash of its text (the text is gone; its hash stays) |
| `purge` of a note | one `purge` line for the note; it covers every revision of that note recorded before it |
| The setting is turned on | `genesis` for a new ledger, then `backfill` lines (4.5) |
| A note's text is written, trashed or restored from the trash | nothing (revisions are what the ledger records) |

A `saveRevision` that changes nothing (the text equals the newest revision) appends nothing. Revision ids are unique within a note; after a purge the same note id may come back (for example from an import) and reuse revision ids, and a later content entry for the same `(noteId, revId)` then replaces the earlier one.

### 4.4 Revision fields the ledger does not hash

A revision has metadata besides its text: time, the note rev it was copied from, size, reason, the revision it was restored from, and fields added later (for example an optional list of `authors`). **None of it is part of a ledger line.** A content entry commits to exactly `kind`, `noteId`, `revId` and the hash of the text. Therefore:

- adding, removing or changing an optional revision field never changes a ledger line or hash, and ledgers written before such a field existed stay valid;
- verifiers ignore every revision field other than `noteId`, `revId` and `text` (the vector `valid-extra-revision-fields` passes revisions with `authors`, `reason` and an unknown key);
- the `author` column (3.2) is not the revision's authors: it is reserved for the key of the device that appended the line. If a later version needs to commit to revision metadata, it does so as a new line version (3.5), never by adding fields to `PL1` lines.

### 4.5 Turning on, off and on again (backfill)

When the setting is turned on and the device has no ledger for the vault, it writes `genesis` and then one `backfill` line for every existing revision: notes in ascending note id order (byte order of the upper-case ULID), each note's revisions oldest first (by time, then by revision id in byte order). `atMs` of a backfill line is the time of the backfill: these revisions were recorded late, and the ledger proves nothing about them before that time.

When the setting is turned on again for a ledger that already exists, the device continues it with lines for what changed while the setting was off. This catch-up runs only when the setting was turned off and on again: opening a vault again with the setting still on resumes the remembered ledger and writes nothing (an app that cannot resume it, for example because the remembered ledger file is gone, starts a new ledger, 4.1). A recorded revision is **standing** when its newest content entry was not removed by a later `prune` of it or `purge` of its note. Per note, in ascending note id order (every note that has a standing revision or a present revision):

1. If no revision of the note is left in the vault and it has standing revisions: one `purge` line for the note (whether or not the note itself still exists).
2. Otherwise one `prune` line per standing revision of the note that is no longer present, in `seq` order of its newest content entry, with that entry's content hash.
3. Then one `backfill` line per present revision of the note, oldest first (by time, then revision id in byte order), that has no standing content entry with the same text hash.

The `prune` and `purge` lines of a catch-up carry the author token `late` (3.2): the revision or note disappeared while nothing was recording, and the line says so instead of looking like an ordinary removal. A `backfill` over a present revision whose standing entry has a different hash is a rewrite, reported by 6.2.

For a new ledger (only `genesis`) this gives exactly the backfill of the first paragraph. The vault vector `vault-catch-up` holds a catch-up with a purge, two prunes and a backfill; its `catchUp` member lets an implementation re-plan it (section 7).

## 5. Receipts and anchors

### 5.1 Receipt line

"Copy head receipt" gives one line of text that the user can paste anywhere (a message, an e-mail, a printed page):

```
postapad-ledger <ledgerId> <seq> <entryHash> <time>
```

`<time>` is the UTC time of the head entry in ISO 8601 with a `Z` suffix and optional milliseconds (`2026-01-01T00:03:00.000Z`); it is informational and never checked against the ledger. Fields are separated by one space. A receipt that does not match this form exactly (prefix in lower case, upper-case ULID, canonical `seq`, lowercase hex) is unreadable and is skipped with an info item.

### 5.2 Head file

When git sync is on, the device writes `.postapad/ledger/<ledgerId>.head` before each sync commit: one line `<seq> <entryHash>` and LF. The git remote then holds dated copies of the head. A verifier turns each head file it finds (in the working tree or in git history) into an anchor of that ledger id. A head file that exists but cannot be read, or is not exactly `<seq> <entryHash>` and LF, is not skipped: the vault verifier reports it (`head-unreadable`, 6.6). Optional plugins may keep other anchors (for example a timestamp proof of the head hash); they reduce to the same `(ledgerId, seq, entryHash)`.

## 6. Verification

Everything runs offline. `verifyLedger(bytes, input) → report` verifies one ledger (6.1 to 6.5); `verifyVault(ledgers, input) → vault report` verifies every ledger of a vault together (6.6). The browser vault has one ledger per device and uses `verifyLedger`; the folder vault and the command line verifier (`postapad ledger verify <vault>`, which reads `.postapad/ledger/*.ledger`, the `.head` files and `.postapad/revisions/`) use `verifyVault`. Inputs of `verifyLedger`:

| Input | Meaning |
| --- | --- |
| `bytes` | The ledger file (or the store's lines joined with LF, each followed by LF). |
| `ledgerId` | The ledger id the caller expects (from the file name or the device's settings). |
| `revisions` (optional) | The revisions present in the vault for this device: `{noteId, revId, text}` each. Other fields are ignored (4.4). |
| `notes` (optional) | Current note texts: `{noteId, text}` each. |
| `anchors` (optional) | Receipt lines (5.1), in order; head files are passed in the same form. |
| `unreadableHeads` (optional, `verifyVault` only) | Ledger ids whose head file could not be read (5.2, 6.6). |
| `noteIds` (optional) | Limits the revision and note checks (6.3) to these notes ("Verify history" of one note). The chain, entry and anchor checks always cover the whole ledger. |

### 6.1 Chain check

Split `bytes` at every LF; when the file ends with LF, the empty piece after the last LF is not a line. Check lines in order, starting at index 0; for each line, the first failing rule gives the break code, and checking stops at the first broken line:

| Order | Code | The line fails when |
| --- | --- | --- |
| — | `empty` | The file has no bytes (reported at line 0). |
| 1 | `incomplete-line` | It is the last piece and the file does not end with LF. |
| 2 | `bad-bytes` | It has a byte outside `0x20`–`0x7E` (non-ASCII, CR, TAB, NUL …). |
| 3 | `unsupported-version` | Its first field is `PL<n>` with `n` ≠ 1 (3.5). |
| 4 | `syntax` | It does not have the form of section 3.2 (field count, patterns, columns per kind). |
| 5 | `seq` | `seq` is not the line's index. |
| 6 | `genesis` | It is line 0 and not `genesis`, or it is a later line of kind `genesis`. |
| 7 | `prev-hash` | `prevHash` is not the entry hash of the line before (64 zeros for line 0). |
| 8 | `ledger-id` | It is line 0 and its ledger id is not the expected `ledgerId`. |

The lines before the break are the **verified prefix**; its last line is the reported head. An edit inside a line that keeps it well formed shows as a `prev-hash` break at the **next** line, so the edited line itself is still in the verified prefix: the break locates the damage to "this line or the one before". An edit of the last line, or a cut of whole lines at the end, cannot break the chain; only anchors (6.4) and revisions (6.3) can show it.

### 6.2 Entry checks

Over the verified prefix, in order:

- A `prune` line whose content hash differs from the hash of the newest content entry for the same `(noteId, revId)` (since that note's last `purge`) is a `prune-mismatch` problem. A `prune` of a revision with no earlier content entry is allowed.
- A content entry for a `(noteId, revId)` that has a **standing** entry (not removed by a later `prune` of it or `purge` of the note) with a **different** hash is a `revision-rewritten` problem, reported at the replacing entry. It catches a revision edited while nothing was recording and then "blessed" by a later backfill. The same hash again is fine, and so is a new entry after the revision was pruned or its note purged (reused revision ids).
- A `prune` or `purge` line with the author token `late` (4.5) gives the info item `disappeared-while-not-recording` (`{code, noteId, seq}`): the app shows how many revisions or notes went away while history was not recording.

### 6.3 Revision and note checks

These run only when the chain is intact (no break, including `unsupported-version`). If the chain is not intact and `revisions` or `notes` were given, the report has the info item `revisions-not-checked` instead, because entries after the break are unknown.

Walk the entries in order and keep, per `(noteId, revId)`, the newest content entry (its hash and `seq`) and whether a later `prune` of that revision or `purge` of that note removed it. Then:

| Code | Kind | When |
| --- | --- | --- |
| `revision-not-recorded` | problem | A present revision has no content entry ("written outside the app?"). |
| `content-mismatch` | problem | The SHA-256 of a present revision's text differs from its newest content entry. |
| `revision-missing` | problem | A content entry that no later `prune` or `purge` removed has no present revision. |
| `revision-present-after-removal` | info | A present revision matches its entry, but a later `prune` or `purge` removed it (for example a crash between the ledger write and the file removal). |
| `unsnapshotted-edits` | info | A note's text differs from the note's newest content entry still standing (not removed by a `prune` of that revision or a `purge`). A note with no such entry gives nothing. |

### 6.4 Anchor checks

For each anchor, in input order (`anchor` = its 0-based index):

| Code | Kind | When |
| --- | --- | --- |
| `anchor-unreadable` | info | It does not match the receipt form (5.1). |
| `anchor-other-ledger` | info | Its ledger id is not the expected `ledgerId` (a receipt of another device's ledger proves nothing about this one). |
| `anchor-not-reached` | problem | Its `seq` is not in the verified prefix (the tail was cut off, or the chain breaks before it). |
| `anchor-mismatch` | problem | The entry hash at its `seq` differs: the history was changed after the receipt was taken (an edited line, or a rewritten chain with consistent hashes, a fork). |

An anchor that matches proves that the verified prefix up to its `seq` existed when the anchor was made.

### 6.5 Report

The report is JSON with exactly these members:

```json
{
  "ok": false,
  "ledgerId": "01JFQ0A1B2C3D4E5F6G7H8J9KM",
  "lines": 6,
  "verified": 4,
  "chain": "broken",
  "head": { "seq": 3, "entryHash": "<64 hex>" },
  "brokenAt": { "line": 4, "code": "prev-hash" },
  "problems": [],
  "info": [{ "code": "revisions-not-checked" }]
}
```

| Member | Meaning |
| --- | --- |
| `ok` | `chain` is `intact` and `problems` is empty. Info items never affect it. |
| `ledgerId` | The ledger id of line 0 when line 0 is a well-formed `genesis` line (even if it fails `prev-hash` or `ledger-id`), else `null`. |
| `lines` | Number of lines in the file, counting an incomplete last line. |
| `verified` | Number of lines in the verified prefix. |
| `chain` | `intact`, `broken`, or `unsupported` (the break is `unsupported-version`). |
| `head` | Head of the verified prefix, or `null` when it is empty. |
| `brokenAt` | `{line, code}` of the first broken line (6.1), or `null`. `line` is the 0-based index, which is the expected `seq`. |
| `problems` | In this order: `prune-mismatch` and `revision-rewritten` items by `seq`; revision items (6.3) sorted by `noteId`, then `revId` (byte order of the strings); anchor items by `anchor`. |
| `info` | In this order: `revisions-not-checked`; `disappeared-while-not-recording` items by `seq`; `revision-present-after-removal` items sorted by `noteId`, then `revId`; `unsnapshotted-edits` items sorted by `noteId`; anchor items by `anchor`. |

Item members: `{code, noteId, revId, seq}` for `content-mismatch`, `revision-missing`, `prune-mismatch` and `revision-rewritten` (`seq` of the entry); `{code, noteId, seq}` for `disappeared-while-not-recording`; `{code, noteId, revId}` for `revision-not-recorded` and `revision-present-after-removal`; `{code, noteId}` for `unsnapshotted-edits`; `{code, anchor, seq}` for `anchor-not-reached` and `anchor-mismatch`; `{code, anchor}` for the anchor info items; `{code}` for `revisions-not-checked`.

Codes are stable identifiers; the app shows a translated sentence per code, and the report itself never contains UI text. The command line verifier prints the vault report (6.6) and exits with 0 when `ok`, 1 when it is not, 2 when the vault cannot be read, and 3 when the vault has no ledger file at all (a vault that never recorded one, or whose ledgers were deleted: never reported as intact). With no ledger, the JSON report still lists the receipts and head files that name one as `anchor-ledger-missing`.

### 6.6 Several ledgers in one vault

`verifyVault` takes every ledger found in the vault, each as `{ledgerId, bytes}` (the ledger id from the file name `<ledgerId>.ledger`), and the same `revisions`, `notes`, `anchors` and `noteIds` as `verifyLedger`, where `revisions` are now all revisions of the vault, whichever device wrote them.

1. **Each chain on its own.** Every ledger is verified with `verifyLedger` (6.1, 6.2, 6.4) without `revisions` and `notes`. A readable receipt goes only to the ledger it names; its `anchor` index in that ledger's report is its index in the vault's `anchors`. A receipt that is unreadable is a vault info item (`anchor-unreadable`). A receipt or head file that names a ledger the vault does not have is a vault **problem** (`anchor-ledger-missing`, `{code, anchor}`): its ledger was deleted, or never reached this vault. A head file that exists but cannot be read gives the problem `head-unreadable` (`{code, ledgerId}`, the file's name without its extension): the caller passes those ids as `unreadableHeads`. (`verifyLedger` of one ledger still treats a receipt of another ledger as the info item `anchor-other-ledger`.)
2. **The union.** The revision and note checks (6.3) run once, over the **intact** ledgers together (`chain` is `intact`). A broken or unsupported ledger contributes none of its lines, not even its verified prefix, and is listed in `broken`. When no ledger is intact and `revisions` or `notes` were given, the checks do not run and the vault info has `revisions-not-checked`.
3. **Per ledger state.** Each intact ledger is walked on its own as in 6.3: per `(noteId, revId)` its newest content entry, and whether a later `prune` or `purge` in the same ledger removed it (a `prune` with no earlier content entry also counts as a removal). Order between ledgers is unknown (times prove nothing), so the union only combines these per-ledger results:

| Code | Kind | When |
| --- | --- | --- |
| `revision-not-recorded` | problem | No intact ledger has a content entry for a present revision. |
| `content-mismatch` | problem | Intact ledgers have content entries for a present revision, but the text's hash equals none of their newest ones. |
| `revision-missing` | problem | Some intact ledger has a content entry for the revision, no intact ledger removed it, and it is not present. |
| `revision-present-after-removal` | info | A present revision matches, but some intact ledger removed it (for example device 2 pruned a revision device 1 had recorded). |
| `unsnapshotted-edits` | info | At least one intact ledger has a standing newest content entry for the note (6.3), and the note's text equals none of them. |

`content-mismatch` and `revision-missing` items also name `ledgerId` and `seq` of the newest content entry in the first intact ledger (ledger id byte order) that has one. With a single ledger these rules give exactly the results of 6.3.

The vault report:

```json
{
  "ok": false,
  "ledgers": [{ "ledgerId": "<from the file name>", "report": { "...": "a 6.5 report" } }],
  "broken": ["<ledger ids whose chain is not intact>"],
  "problems": [],
  "info": []
}
```

`ledgers` and `broken` are in ledger id byte order. `ok` is true when every ledger report is `ok` and `problems` is empty. `problems` holds the union's revision items sorted by `noteId`, then `revId`, then `anchor-ledger-missing` items by `anchor`, then `head-unreadable` items by `ledgerId`; `info` holds, in this order, `revisions-not-checked`, `revision-present-after-removal` items (sorted), `unsnapshotted-edits` items (sorted by `noteId`), then the unreadable receipts by `anchor`. Entry-level problems and info of a ledger (6.2) stay in that ledger's own report; `ok` covers them. Item members are those of 6.5, with `{code, noteId, revId, ledgerId, seq}` for `content-mismatch` and `revision-missing`.

Limit: a `prune` or `purge` in any intact ledger hides the later disappearance of a revision with the same id recorded by another device (only after a purge, when the note comes back and its revision ids are reused).

## 7. Test vectors

[`fixtures/ledger/`](../fixtures/ledger/) holds the shared vectors:

```
fixtures/ledger/
  manifest.json          {"format": "postapad-ledger-vectors", "version": 1, "cases": [...], "vaultCases": [...]}
  cases/<id>.ledger      the ledger bytes, byte-exact
  cases/<id>.json        inputs, line hashes and the expected report
  vault/<id>/<ledgerId>.ledger   one file per ledger of a vault case
  vault/<id>/case.json           inputs and the expected vault report
```

A case file has `id`, `purpose`, `spec` (sections of this document), `ledger` (the `.ledger` file name; the extension only keeps the vectors clear of `*.log` ignore rules), `ledgerId`, the optional inputs `revisions`, `notes`, `anchors`, `noteIds` (section 6), `lineHashes` (SHA-256 of every line without its LF, including an incomplete last line, as a check of the hashing alone) and `report`. A case passes when verifying the `.ledger` bytes with those inputs gives exactly `report` (compared as JSON values, arrays in order).

A vault case (`case.json`) has `id`, `purpose`, `spec`, `ledgers` (`{ledgerId, ledger, lineHashes}` each, in no particular order: the report sorts them), the optional inputs of 6.6 and `report`. It passes when `verifyVault` over those files gives exactly `report`. A vault case may also have `catchUp`: `{ledgerId, from, atMs}`, and then every revision has `at` (its time, ignored by the verifier). Planning the catch-up of section 4.5 over the first `from` lines of that ledger, with those revisions present, and writing the planned events with `atMs` after line `from − 1` must give exactly the remaining lines of the file.

The vectors cover valid histories (backfill, save, restore, prune, purge, reused revision ids after a purge, extra revision fields, author tokens, one-note scope), every break code, every problem and info code (including a rewritten revision and removals found by a catch-up), and the tamper cases: an edited line (middle and last), a deleted line (with and without renumbering), reordered lines (with and without renumbering), a cut tail (with a receipt, with revisions, and with neither), a torn last line, a rewritten chain (fork) and a duplicated `seq`, another device's ledger and receipt, wrong or malformed hashes, CRLF and non-ASCII bytes. The vault cases cover two and three devices, a deleted ledger with a receipt left, no ledger at all with a receipt, unreadable head files, a revision pruned by another device, unrecorded and missing revisions across ledgers, one broken ledger among intact ones, no intact ledger, and receipts routed to their ledgers.

They are generated by `node scripts/ledger-vectors.mjs`, a dependency-free reference generator in which every expected report is written by hand next to the change that makes the case. `scripts/ledger-vectors.test.ts` checks that the committed files equal the generator's output byte for byte (`node scripts/ledger-vectors.mjs --check` does the same) and runs a small independent reference verifier over every case. Never edit the vectors by hand: change the generator, run it, and review the diff.
