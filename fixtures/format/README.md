# Format v1 fixtures

Sample note files for the contract in [`docs/FORMAT.md`](../../docs/FORMAT.md). All content is invented.

**These files are byte-exact.** `.gitattributes` marks `fixtures/**` as `-text`, so git never converts their line endings. Do not open and re-save them in an editor that changes line endings, adds a BOM, normalizes Unicode or adds a final newline. To change one, edit it with a tool that writes exact bytes and review the diff in hex.

Every file must round-trip: `serialize(parse(bytes)) === bytes`.

## expected.json

What a v1 reader must get from each fixture:

| Field | Meaning |
| --- | --- |
| `frontmatter` | `none`, `valid` or `invalid` (FORMAT.md §3.1–3.2) |
| `id` | The note id, or `null` when the note is unadopted (§4) |
| `bom`, `finalNewline` | Whether the file has a BOM / ends with a line ending |
| `lineEnding` | First line ending in the file (`lf`, `crlf`, `cr`; `lf` if none): the ending for inserted lines (§2.2) |
| `segments` | Lengths in UTF-16 code units of `bom`, `open`, `yaml`, `close`, `body` (the `NoteSource` split in `packages/core/src/format/types.ts`); they sum to the decoded text length |
| `unknownKeys` | Top-level keys not in §3.3, in file order |
| `invalidKeys` | Known keys with wrong-typed values (§3.3) |
| `readOnly` | `null` or the reason the file must not be rewritten |
| `displayTitle` | Title per §3.5 |
| `topics` | Parsed topics, when the fixture has them |
| `aiChat` | The `ai-chat` value upper-cased, or `null` when absent or invalid (§3.3), when the fixture lists it |
| `labels` | Labels in body order, using the top-level `labelSet` (§6.2) |

## Fixtures

| File | Purpose |
| --- | --- |
| `basic.md` | Every common known key in canonical order, LF. Baseline round trip. |
| `korean.md` | Korean title, topics and body (NFC), an open and a resolved label, task items. |
| `nfd.md` | Hangul in NFD (decomposed) in title and body, next to NFC text. Must stay NFD; never normalized. |
| `dashes-in-body.md` | `---` in the body: thematic break, setext underline, inside a fenced block, and a later frontmatter-looking block. None is frontmatter. |
| `unclosed-fence.md` | Code fence never closed; `---`, a label and a heading after it are code. Must not be closed or altered. |
| `crlf.md` | CRLF everywhere, including frontmatter. Kept as CRLF; inserted lines use CRLF. |
| `mixed-line-endings.md` | LF frontmatter; body mixes CRLF, LF and one lone CR. All kept; inserted lines use LF. |
| `no-frontmatter.md` | Plain Markdown from another app. Unadopted; reading never adds frontmatter. |
| `empty.md` | Zero bytes. Unadopted, empty body, title `Untitled`. |
| `unknown-keys.md` | Unknown keys (nested map, block list, quoted key, block scalar, `group`), comments, out-of-order known keys, block-style `topics`, a trailing comment, `[[...]]` text (a title link under the link convention, FORMAT.md 6.3). All kept byte-exact. |
| `bom.md` | UTF-8 BOM before the frontmatter. BOM kept; frontmatter still recognized. |
| `no-trailing-newline.md` | Last body line has no line ending. Stays without one. |
| `frontmatter-only.md` | Frontmatter, empty body, closing `---` is the last line without a newline. |
| `empty-frontmatter.md` | `---` directly followed by `---`. Valid, no keys, unadopted. |
| `thematic-break-start.md` | Line 1 is `---` with no closing line: no frontmatter. |
| `invalid-frontmatter.md` | Thematic break + setext heading from another app: looks like frontmatter but the YAML is a scalar. Invalid, kept, never adopted. |
| `duplicate-keys.md` | Duplicate YAML key: invalid frontmatter, kept byte-exact. |
| `nesting-limit.md` | Values nested 64 lists/mappings deep (flow list, block list, flow mapping): the limit, still valid. |
| `nesting-too-deep.md` | A flow list nested 65 deep: past the limit, invalid frontmatter, kept byte-exact. |
| `invalid-values.md` | Known keys with wrong-typed values (`pinned: yes`, `code: 3`, date without time, ...). Kept, behave as absent; unadopted because `id` is invalid. Unknown color/shape names are valid. |
| `future-version.md` | `postapad: 2`: read-only, never rewritten. |
| `code-mode.md` | Whole note in code mode (`code: python`), unfenced code body. |
| `code-mode-conventions.md` | Code note (`code: true`): a label name, task marker, note link, struck-through label and URL in its body are code, not conventions (FORMAT.md 6). |
| `code-mode-empty.md` | `code: ""` is not a code note: Markdown title, labels and checkboxes count. |
| `labels.md` | Labels with label set {중요, 긴급, idea}: open, resolved, inside a wider strikethrough, and non-label contexts (code span/block, link, image, escaped, undefined name, task marker). |
| `local-labels.md` | Note-local labels (`labels`, FORMAT.md 3.3, 6.2) in a flow list: local, resolved local, a name that is also a vault label, and entries that define no label (edge space, empty, `]`, repeated). |
| `local-labels-block-crlf.md` | Note-local labels in a block list with a comment, CRLF, one entry written in NFD. |
| `local-labels-invalid.md` | `labels` with a non-string entry: an invalid value, so the note has no local labels. |
| `overview.md` | `overview: true` (FORMAT.md 3.3, 5.2): the note is the overview page of its folder; an unknown key follows it. |
| `overview-invalid.md` | `overview: "yes"`: not a boolean, so invalid; kept verbatim, behaves as absent. |
| `overview-only.md` | Only `overview: true`, no closing newline: the key is read even without an id. |
| `note-links.md` | Labels next to note links (FORMAT.md 6.2, 6.3): `[[name]]` is a note link, not a label, also inside strikethrough; a label inside other brackets or after an escaped `[` still counts. |
| `title-link-text.md` | Derived title with a note link that has text (FORMAT.md 3.5, 6.3): the title shows the text, not `[[...]]`. |
| `title-link-target.md` | Derived title with links without text: the title link's title, the id link's id in upper case; anchor dropped; text trimmed; inside a block quote. |
| `title-link-code.md` | Derived title: a link in a code span stays text, link text is not stripped of markup, an escaped `\[[` is not a link. |
| `title-embed.md` | Derived title starting with an embed `![[name]]` (FORMAT.md 3.5, 6.5): the title is the attachment name, escapes removed. |
| `table-indented-delimiter.md` | A table delimiter row with four spaces of indentation is not one: the lines are a paragraph and its label counts. A table with three spaces is skipped. |
| `table-gfm-extent.md` | Which lines a table spans (GFM): a line without pipes right after it is a row; a list item or a block quote ends it; a header with more cells than the delimiter row, or a tab before the delimiter row, makes no table. Labels in table lines are skipped, the others count. |
| `labels-flanking.md` | A resolved label needs GFM strikethrough (FORMAT.md 6.2): a letter right after `]~~` or right before `~~[` leaves the label open; punctuation there does not. |
| `title-empty-blocks.md` | Derived title (FORMAT.md 3.5): lines without title text (empty heading, closing sequence only, inline HTML only, empty task, stamp-only task) are skipped, also within a list item. |
| `surrogate-escape.md` | A surrogate pair written as two `\u` escapes in a double-quoted title is one character (FORMAT.md 3.4). |
| `surrogate-escape-lone.md` | Surrogate escapes that are not a high + low pair read as U+FFFD; a pair of `\U` escapes is one character. |
| `invalid-calendar.md` | `created` on February 30 and `updated` at hour 24: date-time syntax, but invalid values (FORMAT.md 3.3). |
| `ai-chat.md` | `ai-chat` (FORMAT.md 3.3) in lower case with a trailing comment: valid, read upper-cased; the look-alike key `ai-chat-model` is unknown and kept. |
| `ai-chat-digits.md` | A plain all-digit `ai-chat` ULID: read from the scalar text like `id`, so it is valid although YAML would resolve it to a number. |
| `ai-chat-invalid.md` | `ai-chat: chat-42` is not a ULID: an invalid value, kept byte-exact, behaves as absent. |

## Resolve stamps (`stamps/`)

Cases for FORMAT.md §6.4. The files are parse cases like the others (`stamps/expected.json` for the inputs, `stamps/out/expected.json` for the expected outputs, so every file round-trips). The `stamps` section of `manifest.json` adds:

| Part | A case passes when |
| --- | --- |
| `reads` | Every checkbox (`checked`, `resolvedAt`) and label (`name`, `resolved`, `resolvedAt`) of `input`, in body order, is as listed. `resolvedAt` is the stamp's time as written, or `null`. |
| `edits` | Applying `ops` to `input` gives exactly the bytes of `output`. `toggleCheckbox` and `resolveLabel` with `at` write that time when they check or resolve; without `at` (stamps off) they write only the state. Unchecking and unresolving remove the item's stamp. |
| `titles` | The derived title (§3.5) of `body` is `title`. |

| File | Purpose |
| --- | --- |
| `stamps/tasks.md` | Checkbox stamps: written, date only, none, left over, followed by text, malformed, two at the end, U+FE0F, tabs and a fraction, inside a multi-line code span; hard-break backslash and trailing-space tails. |
| `stamps/labels.md` | Label stamps: written, none, left over, date only before a comma, a label followed by Hangul or by a letter, a stamp after a wider strikethrough. |
| `stamps/mixed.md` | A label stamp and a checkbox stamp on one task line; CRLF, no final newline. |
| `stamps/breaks.md` | Hard breaks written as a space and a backslash: the stamp goes before the space; a task with only a hard break. |

Every implementation runs the whole section (`fixtures.test.ts`, `corpus.rs`); `npm run corpus:check` checks that its inputs and outputs are parse cases and that indices are in range.

## Dates (`dates` section)

Cases for FORMAT.md §6.7 (date marks) and the `start` / `due` keys (§3.3, §3.4). Bodies and file texts are inline strings in `manifest.json`, not files.

| Part | A case passes when |
| --- | --- |
| `reads` | Every line of `body` with a due or a start is listed (`line` = 0-based index, LF, CRLF and lone CR end a line) with `start` and `due` as written, and no other line has one. A listed time that is not a real date is still the line's mark; apps then show no date (§6.7 Times). |
| `keys` | The valid `start` and `due` of the file `text` are as listed (`null` when absent or invalid). |
| `keyEdits` | Setting `start` / `due` (value `null` removes the key) by §3.4 gives exactly `output`. |
| `edits` | Applying `ops` to `body` gives exactly `output`: `setDue` / `setStart` write (`time`) or clear (`null`) the date mark of `line`; `toggleCheckbox` as in the stamps section (with the `labelSet` of this section). A refused edit leaves `body` unchanged. |
| `titles` | The derived title (§3.5) of `body` is `title`. |

`npm run corpus:check` checks the schema, unique ids, that listed lines exist, are in order and hold their sign and time, and that op fields and line numbers are in range.
