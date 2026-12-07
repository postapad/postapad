# Test fixtures

`fixtures/` is the only test data in this repo. Everything here is invented; no real notes.

Logic that exists in more than one implementation (today: the note file format, the label definitions file and, soon, links) is pinned down by a **language-neutral golden corpus**: plain files plus JSON that any language can read. Every implementation runs the whole corpus in its own test suite, and a change to the format lands together with its corpus cases and every implementation in one change. The corpus never contains code; it states inputs and exact expected results.

Run `npm run corpus:check` (also part of `npm test`) after editing anything here.

## Format corpus (`fixtures/format/`)

Contract: [`docs/FORMAT.md`](../docs/FORMAT.md) (format version 1).

```
fixtures/format/
  manifest.json            index of every case (schema: manifest.schema.json)
  manifest.schema.json     JSON Schema (2020-12) of the manifest
  expected.json            parse expectations for the top-level fixture files
  expected.schema.json     JSON Schema of every expectations file
  *.md                     parse fixtures (see format/README.md)
  edit/
    expected.json          parse expectations for edit-only inputs in edit/
    *.md                   edit-only inputs (also parse cases)
    <case>.out.md          exact expected bytes after an edit case
```

All `.md` files are byte-exact (`.gitattributes`: `fixtures/** -text`). Edit them only with a tool that writes exact bytes, and never let an editor change line endings, add a BOM or a final newline, or normalize Unicode. Paths in JSON are relative to `fixtures/format/` and use `/`.

### Units and identifiers

- **Offsets and lengths** are UTF-16 code units of the decoded text (`offsetUnit: "utf16"`), the unit the editor uses. Implementations in other languages convert (for example from UTF-8 byte offsets) in their test helper. Edit operations address checkboxes and labels by index, not offset.
- **Case ids** are kebab-case (`^[a-z0-9]+(-[a-z0-9]+)*$`) and unique per section. The full id is `<section>/<id>`, for example `edits/basic-set-title`. A parse case id is its file path without `.md`, for example `parse/basic` or `parse/edit/one-line`. Test names use the full id so a failure points at one case.
- **Edit output files** are named `edit/<case id>.out.md`.

### Sections and what each covers

| Section | Operation | A case passes when |
| --- | --- | --- |
| `parse` | parse + round trip | For each fixture in each listed expectations file: parsing the bytes gives every field in its entry (fields marked optional in the schema are checked only when present; `labels` and `checkboxes` are found in the Markdown body, which is empty for a code note, FORMAT.md 6), and `serialize(parse(bytes))` equals the bytes. |
| (all `.md`) | round trip | Every `.md` file in the corpus, including edit outputs, round-trips byte for byte. |
| `edits` | metadata edits, adoption, creation, checkbox toggle, label resolve/unresolve and rename | Applying `ops` in order to `input` gives exactly the bytes of `output`, or the first op that is refused gives `error` and nothing is written. `output` equal to `input` means nothing changes. |
| `yamlScalars` | value quoting (FORMAT.md 3.4) | Writing `value` gives exactly `yaml`: after `key: ` for `context: "string"` (title, source, code language), or as one element of a flow-style `topics` list for `context: "topic"`. |
| `sanitize` | title → file name stem (5.3) | Sanitizing `title` gives `stem`. |
| `filenames` | file name derivation (5.3) | Strategy `strategy` applied to the parse case `input` (its display title, id and `created`), or to the given `meta`, gives `name`. No last-modified time is given, so `date-title` without a valid `created` gives `{title}.md`. |
| `stamps` | resolve stamps (FORMAT.md 6.4) | `reads`, `edits` and `titles` as listed in `format/README.md` (Resolve stamps). |
| `dates` | due and start dates (FORMAT.md 6.7, keys 3.3) | `reads`, `keys`, `keyEdits`, `edits` and `titles` as listed in `format/README.md` (Dates). |
| `collisions` | collision suffixes (5.3) | Placing `name` in a folder holding `existing` gives `result`. `own` is the note's own current file, which does not count as a collision. |

### Edit operations

Operations are pure, primitive edits of the file text. They never bump `updated` on their own: the app composes a save as, for example, "adopt if needed, the user's edit, then `set updated`". After each op, checkbox and label indices are taken from the new text.

| `op` | Fields | Meaning |
| --- | --- | --- |
| `set` | `key`, `value` | Set a known key per FORMAT.md 3.4: replace that key's line(s) in place, or insert a new line after the closest preceding present key in canonical order. A value that is "removed when default" (`topics: []`, `color: "yellow"`, `shape: "square"`, `code: false`, `pinned`/`archived: false`) removes the key instead. `id` and `postapad` are not set by this op. |
| `remove` | `key` | Remove the key's line(s) only. |
| `adopt` | `id`, `created`, `updated` | First edit of an unadopted note (FORMAT.md 4): add `id`, `created`, `updated` and `postapad: 1`, in that order, with `set` placement rules; insert a new frontmatter block at the top (after a BOM) when there is none. |
| `create` | `meta`, `body` | New note: frontmatter in canonical key order with the keys of `meta` that have a non-default value plus `postapad: 1`, LF line endings, then `body` verbatim directly after the closing `---` line (no line-ending conversion, no final newline added). Only valid with `input: null`. |
| `toggleCheckbox` | `index` | Toggle the n-th task list item (0-based, code excluded): write a space or a lower-case `x`. |
| `resolveLabel` | `index` | Wrap the n-th label in `~~`. A label that is already resolved stays unchanged. |
| `renameLabel` | `from`, `to` | Rename every label `[from]` and `~~[from]~~` of the body (code, link text and other non-labels excluded; names compared after NFC) to `[to]`: only the name between the brackets is replaced, so resolved labels stay struck through. The text stays unchanged when the names are equal after NFC, when `to` is empty or has `[`, `]`, CR or LF, or when the result would not read back with every bracketed name, taken as a label, in the same order and state, `from` read as `to` (for example `to` is also a link reference definition of the note, or a `~~` in `to` would strike another label through). `[to]` already in the body is fine: the labels merge. |
| `unresolveLabel` | `index` | Remove a `~~` pair that wraps exactly the n-th label. A label resolved by a wider strikethrough stays unchanged. |

Errors (the edit is refused, nothing is written):

| `error` | When |
| --- | --- |
| `unsupported-version` | The file is read-only because its `postapad` version is not supported (FORMAT.md 7). |
| `invalid-frontmatter` | A frontmatter key would be added or changed while the frontmatter is invalid (3.2). Body edits still apply. |
| `invalid-id` | A frontmatter key would be added or changed while `id` is invalid (4). Body edits still apply. |
| `invalid-value` | A `set` or `create` value has the wrong type or format for its key, for example an `ai-chat` value that is not a ULID (3.3). |

### Adding a case

1. Write the input (if new) under `edit/` and add its entry to `edit/expected.json`. New top-level parse fixtures go to `expected.json` and `format/README.md`.
2. Write the expected output as `edit/<case id>.out.md`, byte-exact, by hand. Never generate an expected output with the implementation under test.
3. Add the case to the right section of `manifest.json` with a `purpose` and the FORMAT.md section in `spec`.
4. Run `npm run corpus:check`.

### What `corpus:check` verifies

`scripts/check-corpus.mjs` has no dependencies and does not parse notes. It checks that:

- `manifest.json` and every expectations file match their JSON Schemas (a small validator for the subset of JSON Schema used; any other schema keyword is an error);
- every listed file exists and is valid UTF-8, and every `.md` file is used by some case;
- case ids are unique and every edit or filename input is a parse case;
- for each parse fixture, the BOM, first line ending, final newline and segment lengths agree with the file's bytes;
- label and checkbox indices exist in the input's expectations, and an expected error matches the input (read-only, invalid frontmatter, invalid `id`).

## Labels corpus (`fixtures/labels/`)

Contract: [`docs/FORMAT.md`](../docs/FORMAT.md) §5.4, the vault's label definitions file `.postapad/labels.json` (version 1).

```
fixtures/labels/
  manifest.json            index of every case (schema: manifest.schema.json)
  manifest.schema.json     JSON Schema (2020-12) of the manifest
  labels.schema.json       JSON Schema of what a writer produces (readers accept more)
  *.json                   files to read (valid, unusual and invalid)
  write/<case id>.out.json exact expected bytes after a write case
```

Files are byte-exact like the format corpus (CRLF, BOM and a missing final newline are deliberate). Paths in the manifest are relative to `fixtures/labels/`.

| Section | Operation | A case passes when |
| --- | --- | --- |
| `parse` | read the file | `status` is `valid`, `unsupported-version` (a higher `version`: read-only) or `invalid`; an invalid case gives `error` (`invalid-json`, `duplicate-key`, `not-an-object`, `invalid-version`, `invalid-labels`). Otherwise `entries` lists every element of `labels` as written (`name` not normalized; `color` the string or `null`; `slot` the valid slot or `null`; `usable` false for an entry that defines no label), and `resolved` the labels an app uses (NFC name, known color or `gray`, hotkey slot or `null`). |
| `writes` | write a label list | Writing `labels` (in order; `from` = index of the entry in the input this label continues, absent for a new label) over `input` (`null` = no file yet) gives exactly the bytes of `output`, or the write is refused with `error` (`read-only`: the input is invalid or newer). `output` equal to `input` means nothing changes. A test also checks that writing the output again with every entry continued gives the same bytes. |

`corpus:check` also checks this corpus without a labels reader: the manifest schema, that every listed file exists and is UTF-8, that no `.json` file is orphaned, that `JSON.parse` agrees with each `status`/`error` (a `duplicate-key` file is JSON, an `invalid-json` file is not), that refused writes start from a non-valid input, and that every write output that starts from nothing or from a file matching `labels.schema.json` matches it too.

## Links corpus (`fixtures/links/`)

Contract: [`docs/FORMAT.md`](../docs/FORMAT.md) §6.3 (link convention 1): note links `[[target#anchor|text]]`, quotes, writing links, URL links and which URLs may be opened; §6.5: embeds `![[name]]`; and §6.6: note embeds `![[ID|text]]` and flattening.

```
fixtures/links/
  manifest.json            index of every case (schema: manifest.schema.json)
  manifest.schema.json     JSON Schema (2020-12) of the manifest
  *.md                     note files to scan (byte-exact, like the format corpus)
```

Offsets are UTF-16 code units into the note **body** (the text after the frontmatter block, FORMAT.md §2). A code note (FORMAT.md §6) is scanned as an empty body: it has no links. Each expected link also gives `raw`, the body text it covers, so the corpus can be read without counting.

| Section | Operation | A case passes when |
| --- | --- | --- |
| `scan` | find the links of a body | The file round-trips, and scanning its body gives exactly `notes` (offsets, `target` as `{kind: "id", id}` with the id upper case or `{kind: "title", title}`, `anchor`, `text`, `quote`), `urls` (offsets, `kind`, `href`, `url`, `image`, `openable`), `quotes` (`link` = index in `notes`, offsets of the block quote lines, quoted `text` joined by `\n`) and `embeds` (offsets from the `!`, attachment `name`, `block`), each in body order. |
| `embedWrites` | write an embed | Writing the embed of attachment `name` gives exactly `embed`; scanning `embed` alone on a line gives back `name` as a block embed. |
| `writes` | write an id link | Writing a link to `noteId` with the optional `text` and `anchor`, in a table row when `table`, gives exactly `link`; scanning the written link gives back the id (upper case), the anchor and the text (trimmed, line breaks as spaces, `null` when empty). |
| `resolve` | backlink index | Feeding every note of `notes` (`key`, `id` or `null`, display `title`, `trashed`, `body`; its links are the note links of `body`) to an index gives: for each `resolve` entry the `state` (`ok`, `trashed`, `missing`, `ambiguous`) and matching note `keys` (ascending UTF-16 order; live notes, or trashed ones when the state is `trashed`); for each `backlinks` entry the links (`source` key and body offset, ordered by source key then offset) that resolve `ok` to that note, and no backlinks for notes not listed; and exactly the `broken` links (links of notes outside the trash whose state is not `ok`, same order). Titles compare after trimming, NFC and case folding. |
| `noteEmbeds` | note embeds (6.6) | `scan`: scanning `body` gives exactly `noteEmbeds` (offsets from the `!`, `id` upper case, `anchor`, `text`, `block`) and the attachment `embeds`, in body order; note embeds are not note links of the body. `attachmentWrites`: as `embedWrites`, for names that would otherwise read as note embeds. `titles`: the derived title of `body` is `title`. `flatten`: flattening the body of `root`, with `notes` (`key`, `id`, `trashed`, `code`, `body`) as the vault, gives exactly `output`. |
| `openable` | URL safety | Whether `url` may be opened (`http://`, `https://`, `mailto:`, no control characters) is `openable`. |

The TypeScript core and the Rust core (`crates/postapad-core/tests/corpus.rs`) both run this corpus.

`corpus:check` checks this corpus without a link parser: the manifest schema, that every file exists and is UTF-8, that no `.md` file is orphaned, that ids are unique, that every `raw` (links and embeds) is the body text at its offsets and items are in body order, that `quotes` lists exactly the links marked `quote`, that every written link starts with `[[` and the upper-case id, that every written embed is `![[...]]`, that every `resolve` backlink and broken offset is a `[[` in a note of the case, and for `noteEmbeds` that every `raw` is the body text at its offsets and each `flatten` root is one of its notes.

## Export fixtures (`fixtures/export/`)

Small exported vaults for the command line tests (`postapad verify` and `postapad stats`): `good/` is a clean export (two notes in two groups, one attachment, label definitions); `bad/` has duplicate ids, a note without an id, a broken note link and a missing attachment. The tests also pack these folders into ZIP archives.

## Sidecar protocol fixtures (`fixtures/sidecar/`)

Contract: [`docs/SIDECAR.md`](../docs/SIDECAR.md) section 13. `golden/` holds one NDJSON file per frame kind, cut from a real run of `postapad sidecar` over a vault with Korean folder and file names, plus `vocabulary.json` (every frame tag, state, error code, detail, event change and method name). `frames/` holds one small case per shape and the invalid lines with their expected error; `sessions/` holds scripted exchanges run against the real binary. The Rust tests (`crates/postapad-sidecar/tests/`) and the TypeScript tests (`packages/sidecar-client/test/`) both read every file. Lines are byte-exact: never let an editor reformat them.

## Git sync scenarios (`fixtures/git-sync/`)

Contract: [`docs/GIT-SYNC.md`](../docs/GIT-SYNC.md) section 10. One JSON scenario per merge rule (base, local and remote trees before a sync; trees, commit and report after it). `packages/git-sync/test/fixtures.test.ts` checks their shape; see [`git-sync/README.md`](git-sync/README.md).

## Dreaming fixtures (`fixtures/ai/dream/`)

A made-up vault for the AI "Dreaming" pass (`packages/core/src/ai/dream/`). `vault.json` holds the notes (id, title, group, `updated`, `due`, `trashed`, body), the defined labels, the groups, the excluded groups, a fixed `now`, and made-up web results. `candidates.json` lists the candidates deterministic finding must and must not return for that vault (trashed and excluded notes are never candidates). `answers.json` holds one model answer per case with its expected verdict: `ok`, `none` or the drop reason; the test also plans the accept of every kept proposal against the current bodies. Expected verdicts are written by hand, never generated by the code under test. `packages/core/test/dream-fixtures.test.ts` runs them.
