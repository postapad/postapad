# Live sync corpus

Contract: [`docs/SYNC.md`](../../docs/SYNC.md) (model version 1). Every implementation of the live sync document model and hub (TypeScript `packages/sync`, Rust hub) runs every file here in its own test suite. A change to the rules lands together with its cases and every implementation.

All text is given as JSON strings: line endings (`\r\n`, `\r`, `\n`), BOM (`﻿`), Korean text and emoji are exact. Offsets and lengths are UTF-16 code units (`offsetUnit: "utf16"`). Case ids are kebab-case and unique per section; test names use `<file>/<section>/<id>`.

```
fixtures/sync/
  materialize.json     split/join, materializePrefix, fmForPrefix, raw entry validity
  rebase.json          external rebase plans
  fallback.json        offline fallback merge
  hostile-updates.json bytes the hub must refuse before decoding them
  ref-budget.json      the hub's budget on the ids an update names outside itself
  resume.json          a hub reopened from saved state
  writing.json         which text a reopened hub takes as the disk text
  frames.json          golden bytes of `sync` channel frames
  scenarios/*.json     multi-replica scenarios (file name = scenario id)
```

## `materialize.json`

| Section | A case passes when |
| --- | --- |
| `roundTrip` | `splitPrefix(file)` gives `prefix` and `body`; the raw entries of `prefix` are `fm` (`null` = invalid block); a hub lineage created from `file` (any ids, epoch 1) holds `fm0.prefix = prefix` and `fm` (`{}` when `null`), and materializes to exactly `file`. |
| `prefix` | `joinNote(materializePrefix(prefix0, fm), body)` equals `expected`. `fm` is a key → raw entry map; key order in the JSON object carries no meaning. |
| `forPrefix` | `fmForPrefix(prefix0, prefix)` equals `fm` (`null` = not expressible per key). |
| `validRaw` | The raw entry check (SYNC.md 4.2) for `key` and `raw` gives `valid`. |

## `rebase.json`

Each case: create a lineage from `file`, rebase onto `external`. The result kind is `result` (`same`, `applied`, `new-lineage`); afterwards the replica materializes to `external`, or still to `file` for `new-lineage`.

## `fallback.json`

Each case: the fallback merge (SYNC.md section 8 steps 2–4) of `base`, `local`, `remote` gives `result` (`unchanged`, `clean`, `conflict`), with `text` for `clean` and `reason` (`overlap`, `frontmatter`) for `conflict`.

## `resume.json`

Each case: a hub is opened on a lineage created from `state` (the text of its saved CRDT state). `saved` is the on-disk text it knew when the state was saved, `file` the file now. `resume(saved, file)` gives `result` (`external`, `pending`, `merged`, `conflict`). Afterwards the hub's text is `text` and `unwritten` says whether it holds a change the file lacks. For `conflict` the hub is unchanged and the text to keep as a `Conflict:` copy is `state`.

## `writing.json`

Each case: a reopened hub's saved `base` (the disk text it knew), the stored `writing` text (`null` = none) and the `file` now. The text taken as the disk text (`resumeDiskText` / `resume_disk_text`) is `disk`; `outsideEdit` is true when it differs from `file`.

## `frames.json`

Each frame: encoding `frame` gives exactly `hex` (bytes as lower-case hex pairs separated by spaces). Fields: `kind`, `noteId`, and per kind `lineage`, `epoch`, `access` (`"read"`/`"edit"`), `reason`, `yHex` (the y-protocols message bytes, copied verbatim), `svHex` (state vector bytes, written as a `varUint8Array`). Decoding `hex` must give `frame` back.

## `hostile-updates.json`

`file` is the note a hub is opened on; an editor of that note is connected and subscribed. Each case sends the bytes of `parts` (hex pairs, each part repeated `times` times, default 1) as `target` `update` (a y update message) or `step1` (a state vector), and the hub must refuse it with `refused` (`malformed`, `incomplete`), or accept it when `refused` is `null` (the controls). A case may set `maxRefs` and `maxRefWork` (the hub's budget on ids named outside an update, defaults as in `HubLimits`). Nothing of a refused case is applied. The cases cover counts the bytes cannot hold, strings that are not UTF-8, `Any` nesting past 64, nested types, subdocuments, JSON items and moves, empty structs, a client with two entries, an item naming a later unit of its own client, client ids and `Any` integers past 53 bits, `Any` integers longer than 10 bytes, structs that end past clock 2^31 − 1, other numbers (delete range ends included) past 32 bits, the caps of 65,536 structs and 65,536 delete ranges per update (SYNC.md 5.4), and the budget on the ids an update names outside itself. Both implementations stay bounded on one crafted message.

## `ref-budget.json`

The hub's budget on the ids an update names outside itself (SYNC.md 5.4): at most `maxRefs` distinct ids (default 65,536), and the sum over clients of the ids named in a client times (the structs the hub holds for it plus those ids) at most `maxRefWork` (default 2^27). Each case opens a hub on `prefix` plus `line` repeated `lines` times (cases may lower `maxRefs` and `maxRefWork`); a guest (peer 2, client id 102, editor) joins and syncs. A step either applies its `edits` to the guest in one transaction, offline, and sends what the hub lacks as one update message, or sends `deleteRanges`: an update with no structs whose delete set holds `count` ranges of `length` units of client `client`, the i-th starting at clock i × (`length` + `gap`). The hub refuses the update with `refused` or accepts it (`null`); after an accepted step the hub's text is the file with the same edits applied. A refused step is the last of its case. An edit is `at`, `delete` (default 0) and `insert` (default empty), repeated `times` (default 1) at `at` + k × `stride`, each position in the text as the edits before it left it (delete first, then insert). The cases cover offline merges and inserts on notes of one and four and a half million units at the default budget (accepted), a flood of ids over the cap (refused), and the work limit on both sides of a lowered budget.

## `scenarios/*.json`

```json
{ "format": 1, "id": "...", "description": "...", "needs": ["hub"], "steps": [ ... ] }
```

Replicas are named (`"hub"` is the hub). Steps run in order:

| `op` | Fields | Meaning |
| --- | --- | --- |
| `create` | `replica`, `clientId`, `file`, `noteId`, `lineage`, `epoch`, `maxUpdatesPerWindow`?, `maxRequestsPerWindow`? | The hub creates a lineage from `file` with that client id (SYNC.md 3.2 order). A hub runner opens the hub with those rate limits (default: unlimited): updates, and step 1 requests, per window. |
| `replica` | `replica`, `clientId`, `role`? | A new empty guest replica with that client id. A hub runner connects and subscribes it with `role` (`owner`, `editor` (default), `viewer`), as peer `clientId` with the identity `{deviceId: "device-<replica>", name: "<replica>"}`. |
| `sync` | `from`, `to`, `refused`?, `type`? | Send `from`'s state the receiver lacks (`encodeStateAsUpdate(from, stateVector(to))`). One side is always the hub. Into the hub the update is checked first (SYNC.md 5.2, 5.4): it must be refused with reason `refused` when given (and then is not applied), else accepted. A hub runner sends it as the y-protocols message `type`: `update` (default), `step1` or `step2`. |
| `insert` | `replica`, `index`, `text`, `forged`? | One local transaction inserting into `body`. |
| `delete` | `replica`, `index`, `length` | One local transaction deleting from `body`. |
| `setFm` / `deleteFm` | `replica`, `key`, `raw` | One local transaction setting / deleting an `fm` key, unchecked. |
| `setMeta` | `replica`, `key`, `value`, `forged`? | A guest writing `meta` directly (only for refusal cases). |
| `setPrefix` | `replica`, `prefix`, `ok` | `setPrefix` returns `ok`. |
| `external` | `replica`, `file`, `result` | Rebase (origin `external`) gives `result`. |
| `expect` | `replica`, `text` or `oneOf` | The replica materializes to `text` (or to one of `oneOf`, where the CRDT decides an order). |
| `expectLineage` | `replica`, `noteId`, `lineage`, `epoch` | `meta` of the replica. |
| `expectConverged` | — | Every replica materializes to the same text. |
| `policy` | `mode`, `blocked` | Hub policy for the note changes (SYNC.md 10.5). Needs a hub implementation. |
| `setMode` | `mode`, `sends`? | The session mode changes (only the mode). |
| `role` | `replica`, `role`, `sends`? | The replica's role changes while connected (SYNC.md 5.2). |
| `send` | `from`, `type`?, `update`, `refused`? | `from` sends the raw bytes `update` (base64) as a y message of `type` (as in `sync`); refused with `refused` when given, else accepted. |
| `rateWindow` | — | The hub starts a new rate window. |
| `disconnect` | `replica`, `sends`? | The replica's connection ends. |
| `takeoverRequest` | `replica`, `requestId`, `sends`? | The replica sends `takeover-request` (SYNC.md 10.5). |
| `takeoverAnswer` | `replica`, `requestId`, `accept`, `sends`? | The replica sends `takeover-answer`. |
| `takeoverCancel` | `replica`, `requestId`, `sends`? | The replica sends `takeover-cancel`. |

- A step with `"forged": true` produces something a correct client never sends (an insert inside a surrogate pair or between the CR and LF of a line break, a write to a hub-only field, a malformed frontmatter value). It also carries `update`: base64 of the v1 update that replica sends to the hub right after the step. A runner whose engine cannot produce the forged change sends `update` at the next `sync` from that replica instead.
- Scenarios with `"needs": ["hub"]` exercise hub policy; a document-only runner skips them. Every op from `policy` down needs the hub.
- `sends` lists every `policy` channel message the hub sends for that step, in order, as `{"to": "<replica>", "message": <the JSON message>}`; sync and awareness frames are not listed. Key order inside a message carries no meaning. Without `sends` the messages are not checked.
- Where concurrent edits race, cases give `oneOf` plus `expectConverged`: both engines must agree, but the corpus does not pin which side wins.
- Scenarios that combine an external rebase with concurrent edits use changes whose minimal line diff is unique, so any minimal line diff gives the same result.
