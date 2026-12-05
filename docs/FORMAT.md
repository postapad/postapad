# Postapad note format, version 1

This is the contract for how Postapad stores notes on disk. Any tool, script, other Markdown app or LLM can read and write these files. Postapad itself follows this document: if the app and this file disagree, the app has a bug.

Test data for this contract lives in [`fixtures/format/`](../fixtures/format/README.md): byte-exact sample files plus `expected.json`, which states what a reader must get from each. TypeScript types and constants live in `packages/core/src/format/`.

Key words: **must** = required for a valid writer/reader; **should** = recommended.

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
color: yellow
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
- New files are written with LF.
- A missing final newline is kept as missing. New files end with a newline.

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
| Anything else (parse error, list, scalar, duplicate keys) | invalid | The block is kept byte-exact and shown as part of the text. Metadata is treated as absent; the derived title (§3.5) comes from the body after the block. Postapad does not add an `id` or any key to this file until the user fixes the YAML. Body edits are still saved. |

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
  A new note gets at least `id`, `created`, `updated`, `postapad`. The body follows the closing `---` line directly (no blank line is added).
- **Existing frontmatter is edited in place**, never regenerated:
  - changing a value replaces only that key's line(s); a trailing `# comment` on a single-line value is kept;
  - a new key is inserted after the closest preceding key in canonical order that is present, or as the first line if none is;
  - removing a key removes only its line(s).
  - A key's lines are its top-level `key:` line plus the directly following lines that are indented, blank, or start with `-` (a block list written in column 1), up to and including the last such non-blank line. Trailing blank lines and comment lines starting in column 1 belong to no key and are kept.
- **Unknown keys**, comments, blank lines, quoting style and key order are kept byte-exact.
- `id`, `created`, `updated`, booleans and `postapad` are always written plain (`created: 2026-12-05T13:20:00+09:00`, `pinned: true`).
- Strings (`title`, `source`, a `code` language, each topic) are written as YAML plain scalars when that is unambiguous, otherwise as double-quoted strings with JSON-style escapes. A string is quoted if it is empty, has leading or trailing spaces, contains `: `, ` #`, a line break or a control character, starts with a YAML indicator character (`-?:,[]{}#&*!|>'"%@` or backtick), or would read as anything other than a string under YAML 1.2 core **or** YAML 1.1 (so `yes`, `off`, `null`, `~`, `12`, `1e3`, `2026-12-05` are quoted). A topic is also quoted if it contains `,`, `[`, `]`, `{` or `}`.
- `topics` is written in flow style: `topics: [home, "weekend: maybe"]`. Block-style lists written by other tools are read and, if untouched, kept.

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

- `.postapad/` — reserved for Postapad's own data (vault settings, label definitions, history, device-local state). Nothing in it is a note.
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
2. Replace each run of the characters `< > : " / \ | ? *` and control characters (U+0000–U+001F, U+007F) with `-`.
3. Replace each run of whitespace (including line breaks) with one space.
4. Trim leading and trailing spaces and dots.
5. Cut to at most 100 UTF-8 bytes without splitting a character or a combining sequence, then trim trailing spaces and dots again.
6. If the part before the first `.` (the whole result when there is none) is a Windows reserved name (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`, any case), insert `_` right after that part: `con` → `con_`, `NUL.old` → `NUL_.old`. (Windows treats `NUL.old.md` as the device `NUL`.)
7. If the result is empty, use `Untitled`.

Hangul and other scripts are kept as they are. Folder names that Postapad creates are sanitized the same way.

**Collisions**: names in one folder are compared after NFC normalization and case folding (Windows and macOS file systems usually ignore case). On a collision the stem gets ` (2)`, ` (3)`, ... before `.md`. A note's own current file does not count as a collision when it is renamed.

File names never depend on the UI language: `Untitled` and the patterns above are fixed.

## 6. Body conventions

The body is GitHub Flavored Markdown (CommonMark plus tables, task lists, strikethrough, autolinks). Postapad gives meaning to these constructs; all of them are ordinary Markdown in other apps.

### 6.1 Checkboxes

GFM task list items: `- [ ] open`, `- [x] done` (`[X]` also counts as done). Toggling a checkbox, anywhere in Postapad, changes only that one character in the source note, writing a space or a lower-case `x`.

### 6.2 Labels

- A **label** is `[name]` where `name` exactly matches (after NFC normalization) a label defined in the vault's label set. Other bracketed text is just text.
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

## 9. Known limitations

- A Markdown file from another app that starts with a thematic break `---` and has another `---` line later is read as having frontmatter (the same rule other frontmatter tools use). If that block is not a YAML mapping it is treated as invalid frontmatter (§3.2): kept and shown, never adopted automatically.
- When Postapad changes a multi-line value of a known key, comments inside that value are not kept.
- A YAML document-end marker `...` does not close the frontmatter.
- File names are cut at 100 bytes; very long titles are only fully visible in the note itself.

## Appendix A. Test corpus

Machine-readable cases for this document live in `fixtures/format/`: `manifest.json` indexes parse, round-trip, edit, value-quoting, file-name and collision cases, and `manifest.schema.json` / `expected.schema.json` are their JSON Schemas. Offsets and lengths in the corpus are UTF-16 code units. The layout, case naming and the meaning of each edit operation are described in [`fixtures/README.md`](../fixtures/README.md). Every implementation of this format must pass the whole corpus.
