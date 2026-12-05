# Postapad note format, version 1

This is the contract for how Postapad stores notes on disk. Any tool, script, other Markdown app or LLM can read and write these files. Postapad itself follows this document: if the app and this file disagree, the app has a bug.

Test data for this contract lives in [`fixtures/format/`](../fixtures/format/README.md): byte-exact sample files plus `expected.json`, which states what a reader must get from each. TypeScript types and constants live in `packages/core/src/format/`.

Key words: **must** = required for a valid writer/reader; **should** = recommended.

Terms used throughout:

- **Character** means a Unicode code point (scalar value). Byte counts are UTF-8 bytes.
- **Whitespace** means exactly the 25 Unicode `White_Space` characters: U+0009–U+000D (tab, line feed, vertical tab, form feed, carriage return), U+0020, U+0085, U+00A0, U+1680, U+2000–U+200A, U+2028, U+2029, U+202F, U+205F, U+3000. Nothing else is whitespace; in particular U+180E, U+200B (zero width space) and U+FEFF are not. **Trimming** removes whitespace at both ends. A **blank** line contains only whitespace.
- **Control characters** are general category `Cc`: U+0000–U+001F and U+007F–U+009F.
- **Case folding** means converting to upper case and then to lower case with the Unicode default full case mappings, independent of locale (`UnicodeData.txt` plus the unconditional `SpecialCasing.txt` mappings, with the `Final_Sigma` rule when lower-casing). This is JavaScript `toUpperCase().toLowerCase()` and Rust `to_uppercase().to_lowercase()`. It maps `ß` and `SS` to `ss`, `ﬁ` to `fi`, and `I`, `i` and the dotless `ı` all to `i` (NTFS compares names in upper case, where `ı` and `I` are one name). `ẞ` (U+1E9E) becomes `ß`, so it does not match `ss`. Because the result only depends on the upper-case string, it treats at least the names as equal that an upper-casing file system does.

## 1. Summary

- One note = one UTF-8 Markdown file (`.md`).
- Metadata is optional YAML frontmatter at the very start of the file.
- The note's identity is the frontmatter `id` (a ULID). The file name and the title are **not** identity.
- The note's group is the folder it sits in. Groups are not stored in the file.
- Postapad never reformats your file. Reading and writing back without an edit gives the identical bytes, including CRLF line endings, a BOM, odd spacing and keys it does not know.

```markdown
---
id: 01JFD3Q8ZK7W2N5V9XGMRT4B6C
created: 2026-12-05T13:20:00+09:00
updated: 2026-12-05T14:02:11+09:00
title: Shopping ideas
topics: [home, weekend]
color: teal
postapad: 1
---
# Shopping ideas

- [ ] light bulbs [중요]
- [x] coffee filters
~~[긴급]~~ ask about the delivery date
```

## 2. File structure

A note file is, byte for byte:

```
[BOM] [frontmatter block] body
```

| Part | Rule |
| --- | --- |
| BOM | Optional UTF-8 BOM (`EF BB BF`). Kept if present. Postapad never adds one. |
| Frontmatter block | Optional. See §3. |
| Body | Everything after the frontmatter block (or the whole file after the BOM when there is none). GitHub Flavored Markdown. May be empty. |

### 2.1 Encoding

- Files **must** be UTF-8. A file that is not valid UTF-8 is shown read-only with a warning and is never rewritten (decoding it would lose bytes).
- Unicode normalization is never applied to file content. Text typed in NFD (for example Hangul from some macOS tools) stays NFD.

### 2.2 Line endings

- LF, CRLF and lone CR all count as line endings when reading.
- Existing line endings are kept exactly, including mixed endings in one file.
- Lines that Postapad inserts into an existing file (a new frontmatter key, a new frontmatter block) use the same ending as the **first line ending in the file**; LF if the file has none.
- The frontmatter of a new file is written with LF. The body of a new note is written exactly as given (for example the text typed or imported): line endings are not converted.
- A missing final newline is kept as missing. Postapad never adds or removes a final newline, also not in the body of a new note: a new note whose body does not end with a line ending is a file without a final newline. (A new note with an empty body ends with the closing `---` and its LF.)

### 2.3 Round-trip guarantee

For the plain-text and formatted (semi-WYSIWYG) editing modes:

- `serialize(parse(file)) === file` for every file, byte for byte.
- An edit changes only the bytes it is about: changing one metadata value rewrites only that key's line(s); toggling a checkbox changes one character; typing changes only the typed range.

A full-WYSIWYG mode, if used, may normalize Markdown only by rules that are listed in this document and tested. Version 1 defines no such rules, so no mode may normalize.

## 3. Frontmatter

### 3.1 Recognition (syntax only)

A frontmatter block exists if and only if:

1. the first line of the file (after an optional BOM) is `---`, optionally followed by spaces or tabs, and
2. a later line is `---`, optionally followed by spaces or tabs (the first such line closes the block).

The block is the opening line, the lines between (the YAML text), and the closing line including its line ending (the closing line may also be the last line of the file without a newline). The body starts right after it. A blank line after the closing `---` belongs to the body.

If line 1 is `---` but no closing line exists, there is no frontmatter; the whole file is body.

Only the first block at the very top counts. Any later `---` line is body Markdown (a thematic break or a setext heading underline). `...` does not close a block.

### 3.2 Validity

After recognition, the YAML text is read with **YAML 1.2, core schema**:

- `yes`, `no`, `on`, `off` are strings, not booleans. Write `true` / `false`.
- Dates are strings. Readers **must not** convert them to date objects in a way that loses the written offset or text.

| YAML text | Frontmatter state | Behavior |
| --- | --- | --- |
| Empty or only comments/whitespace | valid, no keys | Normal. |
| A mapping with unique keys | valid | Normal. |
| Anything else (parse error, list, scalar, duplicate keys, or outside the subset below) | invalid | The block is kept byte-exact and shown as part of the text. Metadata is treated as absent; the derived title (§3.5) comes from the body after the block. Postapad does not add an `id` or any key to this file until the user fixes the YAML. Body edits are still saved. |

Postapad reads a subset of YAML. These are treated as **invalid** frontmatter even where they are valid YAML, which is the safe direction (the block is kept and never adopted or rewritten): a top-level mapping that is indented or written in flow style (`{title: x}`); explicit keys (`? key`); keys written as flow collections (`[a, b]: x`); a `...` line inside the block; tabs used for indentation. Anchors, tags and aliases are accepted; a known key whose value uses one is an invalid value (§3.3). Values of unknown keys are checked only for being well-formed, never for their type.

### 3.3 Known keys

All keys are optional for a reader. Values of the wrong type are **invalid values**: they behave as if the key were absent, they are kept byte-exact, and Postapad does not rewrite them unless the user changes that field.

| Key | Type | Meaning | Written by Postapad |
| --- | --- | --- | --- |
| `id` | ULID string | Identity of the note (§4). Never changes. | On creation or first edit |
| `created` | date-time string | When the note was created. | On creation |
| `updated` | date-time string | Last content or metadata change made through Postapad. | On every save that changes the file |
| `title` | string | Display title. If absent, the title is derived (§3.5). | When the user sets a title |
| `topics` | list of strings | Topics (tags). A note can have several. | When set; removed when empty |
| `color` | color name | Note color (§3.6). | When set; removed when default |
| `shape` | shape name | Note shape (§3.6). | When set; removed when default |
| `code` | `false`, `true` or a language id string | Whole note shown as code. `true` = monospace without highlighting; a string such as `python` = with that language. | When set; removed when `false` |
| `pinned` | boolean | Pinned note. | When `true`; removed when `false` |
| `archived` | boolean | Archived (hidden from the normal list, not deleted). | When `true`; removed when `false` |
| `source` | string | Original file name when the note was created from a dropped or imported file. Base name only, no folder. | On import |
| `postapad` | positive integer | Format version of this file (§7). | On creation or first edit |

**Date-time strings** follow RFC 3339 with seconds and an explicit offset: `2026-12-05T13:20:00+09:00` or `2026-12-05T04:20:00Z`. Postapad writes the local offset of the device. Fractional seconds are accepted on read.

**Topics** are compared after trimming, Unicode NFC normalization and case folding; the first spelling seen is displayed. Empty strings are ignored.

Postapad never stores a `group` key: the group is the folder (§5). A `group` key written by another tool is an unknown key.

### 3.4 Writing rules

- **New frontmatter** (new note, or first edit of a note without one) is written in this canonical key order, with only the keys that have a value:
  `id`, `created`, `updated`, `title`, `topics`, `color`, `shape`, `code`, `pinned`, `archived`, `source`, `postapad`.
  A new note gets at least `id`, `created`, `updated`, `postapad`. The body follows the closing `---` line directly (no blank line is added) and is written verbatim (§2.2).
- **Existing frontmatter is edited in place**, never regenerated:
  - changing a value replaces only that key's line(s);
  - a single-line value's line is: the key as written, `:`, separating whitespace, the value, optionally whitespace plus a `# comment`, and the line ending. Changing the value replaces only the value text; the key, the separating whitespace, the whitespace before the comment (spaces or tabs, any amount), the comment and the line ending are kept byte for byte. If the old value is empty (`color:   # later`), the line becomes `key: ` + the new value + the old whitespace and comment (`color: teal   # later`). The value of a quoted scalar ends at its closing quote, so `"Plan #1"` is a value, not a comment;
  - a new key is inserted after the closest preceding key in canonical order that is present, or as the first line if none is;
  - removing a key removes only its line(s);
  - a replaced line keeps its own line ending; an inserted line uses the file's first line ending (§2.2).
  - A key's lines are its top-level `key:` line plus the directly following lines that are indented, blank, comment lines (also in column 1), or block list items written in column 1 (`-` alone or followed by a space or tab; `-key:` is not a list item), up to and including the last **value line**: a line that is neither blank nor a comment. A line inside a block scalar (`|`, `>`) is a value line even if it starts with `#`. So a comment line between two value lines belongs to the key; blank and comment lines after the last value line belong to no key and are kept when the key is changed or removed.
- **Unknown keys**, comments, blank lines, quoting style and key order are kept byte-exact.
- `id`, `created`, `updated`, booleans and `postapad` are always written plain (`created: 2026-12-05T13:20:00+09:00`, `pinned: true`).
- Strings (`title`, `source`, a `code` language, each topic) are written as YAML plain scalars unless one of the rules below applies; then they are written double-quoted. The result is always valid YAML 1.2 and YAML 1.1 and reads back as the same string. A string is quoted if:
  1. it is empty;
  2. its first or last character is whitespace (any of the 25, for example a leading U+00A0);
  3. it contains a character that is escaped (below), for example a tab, a line break, U+0085, U+2028 or U+2029;
  4. it starts with a YAML indicator character: `-` `?` `:` `,` `[` `]` `{` `}` `#` `&` `*` `!` `|` `>` `'` `"` `%` `@` or backtick;
  5. it contains `: ` or ` #`, or ends with `:` (`Note:` would read as a mapping key);
  6. the whole string matches one of these patterns (YAML 1.2 core schema plus the YAML 1.1 types; matching is case-sensitive unless a pattern lists the variants):

     | Reads as | Patterns |
     | --- | --- |
     | null | `~`, `null`, `Null`, `NULL` |
     | boolean | `true` `True` `TRUE` `false` `False` `FALSE` `yes` `Yes` `YES` `no` `No` `NO` `on` `On` `ON` `off` `Off` `OFF` `y` `Y` `n` `N` |
     | integer | `[-+]?[0-9]+`, `0o[0-7]+`, `0x[0-9a-fA-F]+`, `[-+]?0b[01_]+`, `[-+]?0[0-7_]+`, `[-+]?(0\|[1-9][0-9_]*)`, `[-+]?0x[0-9a-fA-F_]+`, `[-+]?[1-9][0-9_]*(:[0-5]?[0-9])+` |
     | float | `[-+]?(\.[0-9]+\|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?`, `[-+]?([0-9][0-9_]*)?\.[0-9.]*([eE][-+][0-9]+)?`, `[-+]?[0-9][0-9_]*(:[0-5]?[0-9])+\.[0-9_]*`, `[-+]?\.(inf\|Inf\|INF)`, `\.(nan\|NaN\|NAN)` |
     | timestamp | `[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(([Tt]\|[ \t]+)[0-9]{1,2}:[0-9]{2}:[0-9]{2}(\.[0-9]*)?([ \t]*(Z\|[-+][0-9]{1,2}(:[0-9]{2})?))?)?` |
     | merge, value | `<<`, `=` |

     So `yes`, `y`, `off`, `null`, `~`, `12`, `1_000`, `12:30`, `1e3`, `1.2.3`, `.`, `2026-12-05` are quoted; `yES`, `yes please`, `50%`, `2026 plans` and `2026-12-05 meeting` are not;
  7. for a topic only: it contains `,`, `[`, `]`, `{` or `}`.
- A double-quoted string is `"`, the string with these escapes, `"`. `"` is written `\"` and `\` is written `\\`. U+0008, U+0009, U+000A, U+000C and U+000D are written `\b`, `\t`, `\n`, `\f`, `\r`. Every other control character (U+0000–U+001F, U+007F–U+009F, including U+0085) and U+2028, U+2029, U+FEFF, U+FFFE and U+FFFF are written `\u` plus four **lower-case** hex digits (`\u001b`, `\u0085`, ` `). Every other character, including `/`, non-ASCII text, whitespace such as U+00A0 and characters outside the BMP, is written as is. (This is JSON string escaping plus the extra `\u` escapes; all of them are valid in YAML 1.1 and 1.2.) An unpaired surrogate, possible only in a UTF-16 string in memory, is written as U+FFFD.
- `topics` is written in flow style: `topics: [home, "weekend: maybe"]`, elements separated by `, `. Block-style lists written by other tools are read and, if untouched, kept.

### 3.5 Derived title

When `title` is absent, invalid or blank, the display title is taken from the first body block that is a heading (ATX or setext) or a paragraph, also inside lists and block quotes:

1. its first line of text, with inline markup removed and trimmed (task list markers are not text; label brackets are), else
2. `Untitled` (also for an empty body).

Code blocks, thematic breaks, HTML blocks and tables are skipped. A note in code mode (`code` set) uses its first non-blank body line, trimmed.

The derived title is used for display and file names only; it is not written into the file.

### 3.6 Colors and shapes

Values are lower-case names. Version 1 defines:

- colors: `yellow` (default), `orange`, `red`, `pink`, `purple`, `blue`, `teal`, `green`, `gray`
- shapes: `square` (default), `rounded`, `circle`

An unknown name is shown as the default and kept unchanged. New names may be added without a version change.

## 4. Identity

- `id` is a [ULID](https://github.com/ulid/spec): 26 characters of Crockford base32 (`0-9 A-H J K M N P-T V-Z`), first character `0`–`7`. Postapad writes upper case; readers compare ids case-insensitively.
- The `id` never changes, including when the file is renamed, moved, edited in another app, or synced.
- **Notes without an id** (no frontmatter, empty file, or frontmatter without `id`) are *unadopted*. Postapad indexes them by their vault path. Reading, indexing, searching and displaying never write to them. The first edit through Postapad adds `id`, `created`, `updated` and `postapad` (inserting a frontmatter block at the top when none exists, after the BOM if there is one; existing keys are kept). `created` is then the file's last-modified time if the platform provides it, otherwise the time of adoption. Files with invalid frontmatter are not adopted (§3.2).
- **Duplicate ids** (two files with the same id, for example a copied file): both files are kept and shown; Postapad reports the conflict and only assigns a new id to one of them when the user confirms.
- An invalid `id` value is kept and the note is treated as unadopted; Postapad does not replace it without the user's confirmation. Until then, body edits are saved and no frontmatter key is added or changed.

## 5. Vault layout, groups and file names

### 5.1 Vault

A vault is a folder. Notes are the `.md` files in it (extension compared case-insensitively), at any depth, except:

- `.postapad/` — reserved for Postapad's own data (vault settings, label definitions (§5.4), history, device-local state). Nothing in it is a note.
- `attachments/` at the vault root — reserved for files attached to notes.
- any folder whose name starts with `.` (for example `.git`, `.obsidian`).

Reserved names are compared case-insensitively. Postapad never creates a group named `attachments` at the vault root. Other files are ignored and never modified.

In the browser, where there is no real folder, Postapad stores the same logical layout (path + file bytes).

### 5.2 Groups

A note's group is the folder path from the vault root to the file, with `/` as separator (for example `work/meetings`). A file at the vault root has no group. Groups nest. Moving a file to another folder changes its group and nothing else.

### 5.3 File names

The vault setting *file naming* picks one strategy:

| Strategy | Setting value | Pattern | Example |
| --- | --- | --- | --- |
| T1 (default) | `title` | `{title}.md` | `Shopping ideas.md` |
| T2 | `title-id` | `{title}--{id8}.md` | `Shopping ideas--GMRT4B6C.md` |
| T3 | `date-title` | `{YYYY-MM-DD} {title}.md` | `2026-12-05 Shopping ideas.md` |
| T4 | `id` | `{id}.md` | `01JFD3Q8ZK7W2N5V9XGMRT4B6C.md` |

- `{title}` is the display title (§3.5), sanitized as below.
- `{id8}` is the **last** 8 characters of the id (the random part).
- `{YYYY-MM-DD}` is the date of `created` in its own written offset (if `created` is invalid: the file's last-modified date in local time).
- **Rename on title change** (on by default): when a note is saved with a changed display title, its file is renamed to match. T4 names never change. With the option off, a file keeps its name.
- Postapad never reads meaning from a file name. Renaming a file outside Postapad is safe.

**Sanitizing** a title into a file name stem (same rules on every OS, so a vault can move between them):

1. Normalize to NFC.
2. Replace each run of whitespace (see Terms, including tabs and line breaks such as CR LF, U+0085 and U+2028) with one space (U+0020).
3. Replace each run of the characters `< > : " / \ | ? *` and the control characters that are not whitespace (U+0000–U+0008, U+000E–U+001F, U+007F–U+0084, U+0086–U+009F) with one `-`. Steps 2 and 3 touch disjoint sets of characters, so their order does not matter: `a:\tb` gives `a- b`. Other invisible characters (general category `Cf`, such as U+200B, U+200D and U+FEFF) are kept.
4. Trim leading and trailing spaces (U+0020) and dots (U+002E).
5. If the result is longer than 100 UTF-8 bytes, keep the longest prefix that consists of whole **extended grapheme clusters** (Unicode UAX #29) and is at most 100 bytes, so a base letter is never separated from its combining marks, an emoji ZWJ sequence, flag pair or variation sequence is kept whole or dropped whole, and old Hangul jamo sequences stay together. If even the first cluster is longer than 100 bytes, keep the longest prefix of whole characters that fits instead. Then trim trailing spaces and dots again. (The corpus only uses sequences whose segmentation has not changed since Unicode 11.)
6. If the part before the first `.` (the whole result when there is none) is a Windows reserved name (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`, any case), insert `_` right after that part: `con` → `con_`, `NUL.old` → `NUL_.old`. (Windows treats `NUL.old.md` as the device `NUL`.)
7. If the result is empty, use `Untitled`.

Hangul and other scripts are kept as they are. Folder names that Postapad creates are sanitized the same way.

**Collisions**: two whole file names (extension included) in one folder collide when they are equal after NFC normalization, case folding (see Terms: `Straße.md` and `STRASSE.md` collide, and so do `I.md` and `ı.md`) and NFC normalization again. Windows and macOS file systems usually ignore case; the rule errs on the side of treating names as equal, which only costs a suffix, never an overwritten file. On a collision the stem gets ` (2)`, ` (3)`, ... before `.md`. A note's own current file does not count as a collision when it is renamed.

File names never depend on the UI language: `Untitled` and the patterns above are fixed.

### 5.4 Label definitions: `.postapad/labels.json`

The vault's label set (§6.2) is the file `.postapad/labels.json`. It belongs to the vault, so it moves, syncs and is exported with the notes.

```json
{
  "version": 1,
  "labels": [
    { "name": "중요", "color": "red" },
    { "name": "긴급", "color": "orange" },
    { "name": "확인", "color": "blue", "slot": 3 }
  ]
}
```

**Encoding.** UTF-8 JSON (RFC 8259). A leading BOM is accepted and kept; Postapad never adds one.

**Validity.** The file is **invalid** when it is not JSON, when any object in it has the same member name twice (JSON readers disagree on which one wins), when the top level is not an object, when `version` is missing or is not a positive integer written without fraction or exponent (`1`, not `1.0` or `"1"`), when `labels` is missing or not an array, or when an element of `labels` is not an object with a string `name`. Nothing else makes the file invalid.

**Members.**

| Member | Meaning |
| --- | --- |
| `version` | Format version of this file. This document is version **1**. |
| `labels` | The definitions, in order. The order is the display order and fills the hotkey slots. |
| `labels[].name` | The label is written `[name]` in notes. Compared after NFC normalization. |
| `labels[].color` | Optional. A note color name (§3.6). A missing, non-string or unknown value is shown as `gray` and kept unchanged. |
| `labels[].slot` | Optional. Hotkey slot `1`–`9` (Ctrl/Cmd+Shift+digit), an integer written without fraction or exponent. Any other value is ignored and kept. |
| anything else | Unknown members, at the top level and inside entries, are kept byte for byte. |

**Entries that define no label.** An entry whose `name` is empty, has leading or trailing whitespace (Terms), contains `[`, `]`, CR or LF, or equals (after NFC) the name of an earlier usable entry defines no label. This is not an error: the entry is kept as written and is not shown.

**Slots.** Entries with a valid `slot` take that slot; when two claim the same slot, the first in file order wins and the other is treated as having none. Then every usable entry without a slot takes the lowest free slot, in file order, until slots 1–9 are used up. A file without any `slot` therefore gives the first nine labels slots 1–9.

**Missing file.** A vault without the file uses the app's default label set. Postapad writes the file when the user first changes the definitions, or once to copy definitions the user had saved on the device before they were kept in the vault (the device copy is kept).

**Invalid or newer file.** An invalid file is never overwritten automatically: Postapad shows a warning, uses its default label set read-only and leaves the bytes untouched (an export includes them as stored). A file whose `version` is higher than this document's is read-only: its `labels` are used when they follow the rules above, but the file is never rewritten. New optional members do not change the version; a change in the meaning of existing members does.

**Writing.** Changes edit the existing text in place, like frontmatter (§3.4):

- Only the `labels` array is touched. Everything before its `[` and after its `]` (other members, spacing, line endings, a missing final newline) keeps its bytes.
- An unchanged entry keeps its bytes, including unknown members. A changed value replaces only that value's text. A member added to an entry goes right after the closest preceding of `name`, `color`, `slot`, with the separator the entry already uses between its first two members (`, ` when it has one member) and the spacing that member uses around its `:`. A removed member takes one separator with it (the one before it, or after it when it is the first member).
- Entries that define no label are kept, next to the entry that preceded them in the file.
- Two entries that were neighbours keep the separator between them. A new entry is written on one line, `{ "name": …, "color": … }` plus `, "slot": n` when it has one, separated like the existing entries; in an array that was empty, entries go one per line, one indent level deeper than the `labels` line, with the file's first line ending (on one line when the file has no line ending). An array emptied by the user is written `[]`.
- Strings are written as JavaScript's `JSON.stringify` writes them: `"` and backslash escaped, control characters as short escapes or `\u` plus four lower-case hex digits, everything else (Korean, emoji) as is.

A new file is written in this canonical form: two-space indent, LF line endings, a final newline, members `version` then `labels`, each entry on one line as above, `"labels": []` when there are none. The JSON Schema of what a writer produces is [`fixtures/labels/labels.schema.json`](../fixtures/labels/labels.schema.json); readers accept more, as described above.

## 6. Body conventions

The body is GitHub Flavored Markdown (CommonMark plus tables, task lists, strikethrough, autolinks). Postapad gives meaning to these constructs; all of them are ordinary Markdown in other apps.

### 6.1 Checkboxes

GFM task list items: `- [ ] open`, `- [x] done` (`[X]` also counts as done). Toggling a checkbox, anywhere in Postapad, changes only that one character in the source note, writing a space or a lower-case `x`.

### 6.2 Labels

- A **label** is `[name]` where `name` exactly matches (after NFC normalization) a label defined in the vault's label set (`.postapad/labels.json`, §5.4). Other bracketed text is just text.
- Not a label: text in code spans or code blocks; link text or link references (`[text](url)`, `[text][ref]`, `[text]` when a link reference definition `[text]: ...` exists); images; task list markers (`[ ]`, `[x]`); escaped brackets (`\[name]`).
- A label is **resolved** when it is inside GFM strikethrough. Resolving writes exactly `~~[name]~~`; unresolving removes that `~~` pair only when it wraps exactly the label. Resolving never deletes the label or the note.
- Example (with labels `중요` and `긴급` defined): `[중요]` is an open label, `~~[긴급]~~` a resolved one, `[maybe]` is plain text.

### 6.3 Other

Version 1 gives no special meaning to any other syntax. Text such as `[[...]]` is plain text in version 1.

## 7. Versioning

- The format version is the frontmatter `postapad` key. This document is version **1**. A file without the key is read as version 1.
- **No version change** for: new optional keys, new color or shape names, new optional body conventions that do not change the meaning of existing text. Older readers keep the unknown keys, so files stay safe.
- **New version** for anything that changes the meaning or syntax of existing keys or text, or the round-trip rules.
- A reader that sees a higher version than it supports, or a `postapad` value that is not a positive integer, **must** open the file read-only and never rewrite it. (This overrides the "invalid value behaves as absent" rule of §3.3 for this key.)
- Postapad writes `postapad: 1` when it adopts or creates a note. It never lowers a version.

## 8. For LLMs processing this file

- The file is one note. Text between the first two `---` lines at the very top is YAML metadata; everything after is the note body in Markdown.
- `id` identifies the note. Never change or invent it for an existing note; to refer to a note, use its `id`, not its file name or title.
- Keep every key you do not understand, exactly as written. Do not reorder keys or reformat YAML.
- Booleans are `true`/`false`; dates look like `2026-12-05T13:20:00+09:00`.
- Keep the file's line endings (CRLF stays CRLF) and do not normalize whitespace or Unicode.
- `[name]` may be a label (a tag inside text, often Korean such as `[중요]` "important" or `[긴급]` "urgent"). `~~[name]~~` means the label was resolved; it is still part of the note. To resolve a label, wrap it in `~~`; never delete it.
- `- [ ]` / `- [x]` are open / done checkboxes.
- The folder a file is in is its group; there is no group key.
- `.postapad/labels.json` lists the label names (§5.4). When editing it, keep members you do not understand and the order of entries; never delete it to "fix" it.

## 9. Known limitations

- A Markdown file from another app that starts with a thematic break `---` and has another `---` line later is read as having frontmatter (the same rule other frontmatter tools use). If that block is not a YAML mapping it is treated as invalid frontmatter (§3.2): kept and shown, never adopted automatically.
- When Postapad changes a multi-line value of a known key, comments inside that value are not kept.
- A YAML document-end marker `...` does not close the frontmatter; a `...` line inside it makes the frontmatter invalid (§3.2).
- Postapad reads a YAML subset (§3.2): rarer valid YAML layouts are treated as invalid frontmatter, which is kept but not adopted or edited.
- File names are cut at 100 bytes; very long titles are only fully visible in the note itself.

## Appendix A. Test corpus

Machine-readable cases for this document live in `fixtures/format/` and, for `.postapad/labels.json` (§5.4), in `fixtures/labels/`. In `fixtures/format/`, `manifest.json` indexes parse, round-trip, edit, value-quoting, file-name and collision cases, and `manifest.schema.json` / `expected.schema.json` are their JSON Schemas. Offsets and lengths in the corpus are UTF-16 code units. The layout, case naming and the meaning of each edit operation are described in [`fixtures/README.md`](../fixtures/README.md). Every implementation of this format must pass the whole corpus.
