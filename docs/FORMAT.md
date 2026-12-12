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
- A line break typed or pasted in the editor takes the ending of the line it is typed in (on the last line: of the line before), so an LF frontmatter over a CRLF body gets CRLF in the body. The editor never writes a lone CR for a new line break (CRLF instead), and never leaves a lone CR, an empty line and an LF next to each other (they would read back as one CRLF).
- The frontmatter of a new file is written with LF. The body of a new note is written exactly as given (for example the text typed or imported): line endings are not converted.
- A missing final newline is kept as missing. Postapad never adds or removes a final newline, also not in the body of a new note: a new note whose body does not end with a line ending is a file without a final newline. (A new note with an empty body ends with the closing `---` and its LF.)

### 2.3 Round-trip guarantee

For every editing mode (plain text, formatted and rich text):

- `serialize(parse(file)) === file` for every file, byte for byte. Opening, viewing, switching modes and saving never change a byte.
- An edit changes only the bytes it is about: changing one metadata value rewrites only that key's line(s); toggling a checkbox changes one character; typing changes only the typed range.

No mode normalizes Markdown. The rich text mode hides Markdown markers, so a few user edits there write slightly different bytes than the same keys would in the other modes; these edit rules are listed in §2.4. They apply only to the edit the user makes, never to untouched text.

### 2.4 Full-mode editing

In rich text mode the markers of the note body are hidden (heading `#`, emphasis `*` `_`, strikethrough `~~`, code backticks, link brackets and destinations, list and quote markers, escape backslashes, setext underlines; task boxes and bullets are drawn as widgets). Each rule below turns one user action into one minimal change. The rules never run on load, save or a mode switch (except a pending fence, E-6, which is escaped on leaving the line, focus loss, a mode switch or Esc), never in the frontmatter, inside code spans or code blocks (except E-7), or while an input method (IME) composition is active; a composition is inserted exactly where the caret is. Positions count a line break as one character, so line endings (LF, CRLF, lone CR, §2.2) are never touched by a rule; a new line break follows §2.2.

- **E-1 Caret at a hidden closing marker.** A caret at the end of emphasis, strong or strikethrough text is inside the closing marker, so typed text continues the format (`**bold|**` + `x` → `**boldx**`); with several closing markers in a row it is inside all of them. A caret at the end of a code span or link text is after the hidden closing part, so typed text does not extend them (`[a](u)` + `x` → `[a](u)x`). The caret stays on the other side when it came from there: ArrowRight at the end of bold text leaves it, ArrowLeft from after a link enters its text. The bold, italic or strikethrough command with an empty caret at the end of that element's text changes no text and moves the caret to the other side of the element's closing marker: from inside, past it (the format is turned off: `**bold|**` → `**bold**|`); from right after it, back inside (turned on), passing only other hidden closing markers on the way. Anywhere else the command works as in the other modes (E-5). A toolbar shows the format as on with the caret inside the closing marker and as off right after it.
- **E-2 Backspace at the start of a block.** With the caret at the start of a block's visible text, Backspace removes only the block's hidden prefix, innermost first: a task box (`- [ ] x` → `- x`), a list marker (`  - x` → `  x`, indentation kept; an ordered marker `1. ` or `1) ` likewise), a heading marker (`## x` → `x`), one quote level (`> > x` → `> x`). Hidden opening markers between the prefix and the caret are kept (`- **x**` → `**x**`).
- **E-3 Deleting next to hidden markers.** A deletion never leaves a hidden marker without its partner:
  - Backspace or Delete next to hidden inline markers deletes the nearest visible character beyond them (one grapheme cluster), not the markers; at the edge of the line it deletes the line break.
  - When a deletion (a selection, a word deletion, cut, typing or pasting over a selection) covers one marker of an emphasis, strong, strikethrough, code, link or autolink element but not the other, the marker whose partner stays is kept and the element keeps its remaining text (`xx **bo|ld**` with `xx **bo` selected → `**ld**`). Text typed over such a selection is inserted where the selection started, after a kept opening marker.
  - When the whole text of an emphasis, strong, strikethrough, code, autolink, link or image element is deleted and nothing is typed in its place, its markers are deleted too, with a link's or image's destination and title (`**b**` → nothing, never `****`, which reads as a thematic break; `[a](u)` → nothing, never an invisible `[](u)`).
  - When everything between two emphasis, strong, strikethrough or code elements of the same kind with the same marker text (`**` and `**`, not `**` and `__`) is deleted, the closing marker of the first and the opening marker of the second are deleted too, so the two become one element (`**a** **b**` with the space deleted → `**ab**`, never `**a****b**`); this repeats for elements nested the same way (`***a*** ***b***` → `***ab***`). Links and images are never joined.
  - Deleting an escaped character deletes its hidden backslash (`\*`); deleting the line break after a hidden hard-break backslash deletes that backslash. A hidden backslash whose character stays is kept.
- **E-4 Table cells.** Editing a table cell replaces only the source range of that cell's content: padding, the delimiter row, outer pipes (or their absence) and line endings stay. In the new content `|` is written `\|`, backslashes right before a pipe are doubled (so the cell reads back exactly as typed: typed `a\|b` is stored `a\\\|b`), other backslashes stay as typed, and a line break becomes a space. Adding or removing a row or column changes only the text of that row or column; every other byte (other cells, padding, outer pipes, line endings) stays, and ragged rows stay ragged.
- **E-5 Commands.** Formatting commands (toolbar, shortcuts, menus, list continuation on Enter, indentation) produce the same bytes in every mode, except the caret move described in E-1. Enter with the caret at the end of a line that opens a code fence (at most 3 spaces and quote markers, then 3 or more backticks or tildes, then an optional info string; no backtick in the info string of a backtick fence) whose block has no closing fence inserts a line break, an empty line for the code and a closing fence of the same run with the opening line's indentation and quote markers (` ```js ` + Enter → ` ```js `, an empty line with the caret, ` ``` `; inside a quote the empty line keeps the quote markers). It is one undo step, and a line break that arrives after an IME commits the info string does the same. When the block already has a closing fence, Enter inserts only a line break.
- **E-6 Typed punctuation.** When the user types one of `` \ ` * _ ~ [ ! < > # - + = . ) | `` and the character, inserted as is, would create or change Markdown syntax (the block or inline structure differs from the structure with the character escaped), it is inserted as `\` plus the character; the backslash is hidden in full mode. Every other character (letters, Hangul, spaces, `]`, ...) is inserted as typed, and so is a listed character that does not change the structure (`2 * 3`, `#tag`, `a_b`). Exempt (inserted as typed):
  - a block marker typed at a line start with nothing after the caret on the line: `-`, `+`, `*`, `#` to `######`, `>`, or digits followed by `.` or `)`, after optional indentation and quote markers. A following space completes the shortcut (`- `, `* `, `+ `, `1. `, `1) `, `# `, `> `; `- [ ] ` makes a task). If the next character typed is not a space or tab and the marker would still be syntax with it, the marker is escaped then (`>5` → `\>5`). Markers typed one right after another (`>-`, `>>`, `##`) are decided together by the next character, and it is the first one that is escaped (`>-x` → `\>-x`). A marker left alone on its line keeps its Markdown meaning (`-` alone is an empty list item). Right under a paragraph line a lone `-` (`-`, `- `) is a setext underline in Markdown; while the caret stays on that line it is a list being started: it is stored as typed, the paragraph is not drawn as a heading, the line stays visible and Backspace removes one character. Typing on (`- item`) makes a list item; leaving the line keeps the text unchanged, so it then reads as the setext heading it is in Markdown (no escape is added). A second `-` (`--`) is escaped as any other character that would make an underline.
  - a `*` or `~` that closes an emphasis, strong or strikethrough element ending at the caret whose opening marker was plain text (`a*b*`, `**b**`, `~~b~~`); a `*` that splits an existing element is escaped.
  - a character right after an unescaped backslash, and a character where a backslash would not be an escape (inside a code span, so `` `code` `` typed makes a code span).
  - an opening code fence: the backtick or tilde that makes the line, after at most 3 spaces and quote markers, a run of 3 of that character with nothing after the caret, outside a code block. It is pending while the caret stays on the line: more run characters and an info string may follow (they are inside the code block, so the rule does not run on them). Enter keeps it a fence (and closes it, E-5). If the caret leaves the line, the editor loses focus, the mode changes or Esc is pressed first, every character of the run is escaped (`` \`\`\` ``), so no part of it can pair with a later backtick. A backtick typed into a backtick fence's info string escapes the run the same way and is then decided as any other character. Markdown and Formatted mode keep the run as typed.

  A backtick that is escaped escapes the plain backticks right before it too (`` \`\`\` ``, never `` ``\` ``), so the rest of a run cannot pair with a later one. Thematic breaks (`---`), setext underlines (except a lone `-` left under a paragraph, above), tables and Markdown links are therefore not created by typing in full mode (`[a](u)` typed is stored as `[a](u\)`); use the other modes or the commands. Labels (`[name]`) and note links (`[[ID|text]]`) are typed as is. Pasted or dropped text is inserted unchanged.
- **E-7 Typed closing fence.** Inside a code block whose closing fence was inserted by Enter (E-5), the backtick or tilde that makes the caret's line a fence run at least as long as that closing fence, with nothing after the caret, while the next line is that closing fence, does not add a second fence: the typed run and the line break before it are removed and the caret goes to the start of the line after the closing fence, so what is typed next is outside the block: the next line when it is empty (only blanks and the fence's quote markers), otherwise a new line inserted after the closing fence with the fence's indentation and quote markers (it stays in the same list item or quote). Typing ` ``` `, Enter, `code`, Enter, ` ``` ` at the end of a note therefore stores exactly one block and a new line (` ``` `, `code`, ` ``` `, empty line with the caret). One undo step brings the typed run back. A closing fence typed anywhere else is ordinary text in the code block.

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

Postapad reads a subset of YAML. These are treated as **invalid** frontmatter even where they are valid YAML, which is the safe direction (the block is kept and never adopted or rewritten): a top-level mapping that is indented or written in flow style (`{title: x}`); explicit keys (`? key`); keys written as flow collections (`[a, b]: x`); a `...` line inside the block; tabs used for indentation; lists and mappings (flow or block) nested more than 64 deep in the value of a top-level key (a value that is itself a list or mapping is depth 1). Anchors, tags and aliases are accepted; a known key whose value uses one is an invalid value (§3.3). Values of unknown keys are checked only for being well-formed, never for their type.

### 3.3 Known keys

All keys are optional for a reader. Values of the wrong type are **invalid values**: they behave as if the key were absent, they are kept byte-exact, and Postapad does not rewrite them unless the user changes that field.

| Key | Type | Meaning | Written by Postapad |
| --- | --- | --- | --- |
| `id` | ULID string | Identity of the note (§4). Never changes. | On creation or first edit |
| `created` | date-time string | When the note was created. | On creation |
| `updated` | date-time string | Last content or metadata change made through Postapad. | On every save that changes the file |
| `title` | string | Display title. If absent, the title is derived (§3.5). | When the user sets a title |
| `topics` | list of strings | Topics (tags). A note can have several. | When set; removed when empty |
| `labels` | list of strings | Note-local labels: names that are labels in this note only (§6.2). | When the user makes a label for this note only; removed when empty |
| `start` | date or date-time string | When work on the note starts (§6.7). | When set; removed when cleared |
| `due` | date or date-time string | When the note is due (§6.7). | When set; removed when cleared |
| `color` | color name | Note color (§3.6). | When set; removed when default |
| `shape` | shape name | Note shape (§3.6). | When set; removed when default |
| `code` | `false`, `true` or a language id string | Whole note shown as code (a code note, §6). `true` = monospace without highlighting; a string such as `python` = with that language (Postapad highlights `javascript`, `typescript`, `python`, `json`, `css`, `html`, `markdown`, `rust`, `shell`, `sql`, `yaml`, `java`, `c`, `cpp` and common short names such as `js`, `py`, `sh`; any other id is kept and shown without highlighting); an empty string counts as `false`. | When set; removed when `false` |
| `pinned` | boolean | Pinned note. | When `true`; removed when `false` |
| `archived` | boolean | Archived (hidden from the normal list, not deleted). | When `true`; removed when `false` |
| `overview` | boolean | The note is the overview page of the group (folder) it sits in (§5.2). Its title and body describe the group; a reader may list the group's other notes under it. Meaningful only in a note inside a folder: in a file at the vault root it is kept and ignored. | When `true`; removed when `false` |
| `source` | string | Original file name when the note was created from a dropped or imported file. Base name only, no folder. | On import |
| `ai-chat` | ULID string | The AI chat the note was saved from. Chats are kept on the device that had them and are not part of the vault, so the chat may be missing; the note is complete without it. A ULID as for `id` (§4), compared case-insensitively. | When a chat is saved as a note |
| `postapad` | positive integer | Format version of this file (§7). | On creation or first edit |

**Date-time strings** follow RFC 3339 with seconds and an explicit offset: `2026-12-05T13:20:00+09:00` or `2026-12-05T04:20:00Z`. Postapad writes whole seconds (a fraction is dropped, not rounded) and the device's local offset at that instant, as `+HH:MM` or `-HH:MM`, so a zero offset is written `+00:00`, not `Z`. A reader accepts `Z`, any offset and fractional seconds. A value is a valid date-time only when it has this syntax (`YYYY-MM-DDTHH:MM:SS`, an optional `.` plus digits, then `Z` or `+HH:MM` / `-HH:MM`, ASCII digits, upper-case `T` and `Z`) **and** names a real time: the date exists in the Gregorian calendar (leap years every 4 years, except centuries not divisible by 400), the hour is 00–23, the minute 00–59, the second 00–60 (60 is a leap second, as in RFC 3339) and the offset at most 23:59. So `2026-02-30T10:00:00+09:00`, `2027-02-29T00:00:00Z` and `2026-12-05T24:00:00Z` are invalid values of `created` and `updated`.

**Date strings** are `YYYY-MM-DD` (ASCII digits) naming a real date by the same calendar rule: `2026-12-05`. `start` and `due` take a date string or a date-time string; anything else (`2026-12-05 17:00`, `2026-12-05T17:00`, `2026-02-30`, `Dec 5`) is an invalid value. A date string means a whole calendar day in the reader's time zone (§6.7). In YAML 1.1 an unquoted `2026-12-05` is a timestamp; a reader must read it as the string as written (§3.2).

**Topics** are compared after trimming, Unicode NFC normalization and case folding; the first spelling seen is displayed. Empty strings are ignored.

**Local labels** (`labels`) are kept as written, in file order. An entry defines a label named by its NFC form unless it breaks the name rules of label definitions (§5.4: empty, whitespace at either end, or containing `[`, `]`, CR or LF) or equals (after NFC) an earlier entry; such entries define nothing and are kept. A list with an element that is not a string is an invalid value.

Postapad never stores a `group` key: the group is the folder (§5). A `group` key written by another tool is an unknown key.

### 3.4 Writing rules

- **New frontmatter** (new note, or first edit of a note without one) is written in this canonical key order, with only the keys that have a value:
  `id`, `created`, `updated`, `title`, `topics`, `labels`, `start`, `due`, `color`, `shape`, `code`, `pinned`, `archived`, `overview`, `source`, `ai-chat`, `postapad`.
  A new note gets at least `id`, `created`, `updated`, `postapad`. The body follows the closing `---` line directly (no blank line is added) and is written verbatim (§2.2).
- **Existing frontmatter is edited in place**, never regenerated:
  - changing a value replaces only that key's line(s);
  - a single-line value's line is: the key as written, `:`, separating whitespace, the value, optionally whitespace plus a `# comment`, and the line ending. Changing the value replaces only the value text; the key, the separating whitespace, the whitespace before the comment (spaces or tabs, any amount), the comment and the line ending are kept byte for byte. If the old value is empty (`color:   # later`), the line becomes `key: ` + the new value + the old whitespace and comment (`color: teal   # later`). The value of a quoted scalar ends at its closing quote, so `"Plan #1"` is a value, not a comment;
  - a new key is inserted after the closest preceding key in canonical order that is present, or as the first line if none is;
  - removing a key removes only its line(s);
  - a replaced line keeps its own line ending; an inserted line uses the file's first line ending (§2.2).
  - A key's lines are its top-level `key:` line plus the directly following lines that are indented, blank, comment lines (also in column 1), or block list items written in column 1 (`-` alone or followed by a space or tab; `-key:` is not a list item), up to and including the last **value line**: a line that is neither blank nor a comment. A line inside a block scalar (`|`, `>`) is a value line even if it starts with `#`. So a comment line between two value lines belongs to the key; blank and comment lines after the last value line belong to no key and are kept when the key is changed or removed.
- **Unknown keys**, comments, blank lines, quoting style and key order are kept byte-exact.
- `id`, `created`, `updated`, `start`, `due`, `ai-chat`, booleans and `postapad` are always written plain (`created: 2026-12-05T13:20:00+09:00`, `due: 2026-12-10`, `pinned: true`).
- Strings (`title`, `source`, a `code` language, each topic, each local label) are written as YAML plain scalars unless one of the rules below applies; then they are written double-quoted. The result is always valid YAML 1.2 and YAML 1.1 and reads back as the same string. A string is quoted if:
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
  7. for a topic or a local label only: it contains `,`, `[`, `]`, `{` or `}`.
- A double-quoted string is `"`, the string with these escapes, `"`. `"` is written `\"` and `\` is written `\\`. U+0008, U+0009, U+000A, U+000C and U+000D are written `\b`, `\t`, `\n`, `\f`, `\r`. Every other control character (U+0000–U+001F, U+007F–U+009F, including U+0085) and U+2028, U+2029, U+FEFF, U+FFFE and U+FFFF are written `\u` plus four **lower-case** hex digits (`\u001b`, `\u0085`, ` `). Every other character, including `/`, non-ASCII text, whitespace such as U+00A0 and characters outside the BMP, is written as is. (This is JSON string escaping plus the extra `\u` escapes; all of them are valid in YAML 1.1 and 1.2.) An unpaired surrogate, possible only in a UTF-16 string in memory, is written as U+FFFD.
- **Reading surrogate escapes.** In a double-quoted scalar, a `\u` or `\U` escape of a surrogate code point (U+D800–U+DFFF) is read as a UTF-16 code unit: a high surrogate escape (D800–DBFF) directly followed by a low surrogate escape (DC00–DFFF) is one character (`"😀"` reads as U+1F600, as in JSON); every other surrogate escape (a lone half, a low before a high, a high followed by anything but a low surrogate escape) reads as U+FFFD. So a value never holds an unpaired surrogate, and readers in any language get the same string. The bytes of the file are kept as written.
- `topics` and `labels` are written in flow style: `topics: [home, "weekend: maybe"]`, `labels: [draft, 확인]`, elements separated by `, `. Block-style lists written by other tools are read and, if untouched, kept. Postapad writes `labels` entries as given (entries that define no label included), never sorted or normalized.

### 3.5 Derived title

When `title` is absent, invalid or blank, the display title is taken from the lines of headings (ATX or setext) and paragraphs, also inside lists and block quotes, in body order:

1. the **title text** of the first such line that has any: the line with inline markup removed and trimmed (task list markers are not text; label brackets are), else
2. `Untitled` (also for an empty body).

A line without title text is skipped and the next line is tried, also the next line of the same paragraph or list item: an empty heading (`#`, or only a closing sequence such as `# #`), a heading of only inline HTML (`# <span></span>`), an empty task `- [ ] `, a task that holds only stamps or date marks (below). Test case: `title-empty-blocks.md`.

Resolve stamps (§6.4) and date marks (§6.7) are not title text: before inline markup is removed, every text outside code spans that has the syntax of a stamp or a date mark is removed with its leading spaces and tabs, whether or not it belongs to an item (so the rule needs no label set): `- [x] buy milk ✅ 2026-12-05T14:02:11+09:00` gives `buy milk`, `## Release 📅 2026-12-20` gives `Release`. The spaces after a task list marker count as leading spaces here (`- [x] ✅ 2026-12-05` has no title text, like `- [ ] `), and a backslash escapes only ASCII punctuation (in `C:\ ✅ 2026-12-05` the space after the backslash starts a stamp).

A note link `[[target#anchor|text]]` (§6.3) counts as its display text: the text, or without text its target (the title of a title link, the id of an id link in upper case; the anchor is dropped). The text is used as written: no markup in it is removed, and backslash escapes in it are removed. An attachment embed `![[name]]` (§6.5) counts as its name. A note embed `![[ID|text]]` (§6.6) counts like a note link: its text, or without text its id in upper case. A link or embed inside a code span is not one.

Code blocks, thematic breaks, HTML blocks and tables are skipped. A code note (§6) uses its first non-blank body line, trimmed.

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
- `attachments/` at the vault root — reserved for files attached to notes: `attachments/<note id>/<name>` (§6.5).
- any folder whose name starts with `.` (for example `.git`, `.obsidian`).

Reserved names are compared case-insensitively. Postapad never creates a group named `attachments` at the vault root. Other files are ignored and never modified.

In the browser, where there is no real folder, Postapad stores the same logical layout (path + file bytes).

### 5.2 Groups

A note's group is the folder path from the vault root to the file, with `/` as separator (for example `work/meetings`). A file at the vault root has no group. Groups nest. Moving a file to another folder changes its group and nothing else.

**Overview page.** A note with `overview: true` (§3.3) in a folder is that group's overview page; the mapping is the folder, so it follows a renamed or moved folder and needs no side file. If several notes of one folder carry the key, the one with the lowest `id` (compared case-insensitively) is the overview and the others are ordinary notes; no file is rewritten to resolve it. A note at the vault root with the key has no group and is ignored. A value that is not a boolean is an invalid value (§3.3): the note is not an overview and the key is kept as written. Adding the key is a new optional key, so it does not change the format version (§7).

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
- `{YYYY-MM-DD}` is the date of `created` in its own written offset (if `created` is missing or invalid (§3.3): the file's last-modified date in local time; if the platform gives no last-modified time either, the date and the space after it are left out, so the name is `{title}.md`).
- **Rename on title change** (on by default): when a note is saved with a changed display title, its file is renamed to match. T4 names never change. With the option off, a file keeps its name.
- Postapad never reads meaning from a file name. Renaming a file outside Postapad is safe.

**Sanitizing** a title into a file name stem (same rules on every OS, so a vault can move between them):

1. Normalize to NFC.
2. Replace each run of whitespace (see Terms, including tabs and line breaks such as CR LF, U+0085 and U+2028) with one space (U+0020).
3. Replace each run of the characters `< > : " / \ | ? *` and the control characters that are not whitespace (U+0000–U+0008, U+000E–U+001F, U+007F–U+0084, U+0086–U+009F) with one `-`. Steps 2 and 3 touch disjoint sets of characters, so their order does not matter: `a:\tb` gives `a- b`. Other invisible characters (general category `Cf`, such as U+200B, U+200D and U+FEFF) are kept.
4. Trim leading and trailing spaces (U+0020) and dots (U+002E).
5. If the result is longer than 100 UTF-8 bytes, keep the longest prefix that consists of whole **extended grapheme clusters** (Unicode UAX #29) and is at most 100 bytes, so a base letter is never separated from its combining marks, an emoji ZWJ sequence, flag pair or variation sequence is kept whole or dropped whole, and old Hangul jamo sequences stay together. If even the first cluster is longer than 100 bytes, keep the longest prefix of whole characters that fits instead. Then trim trailing spaces and dots again. (The corpus only uses sequences whose segmentation has not changed since Unicode 11.) In a note file name the cut applies to the title part `{title}` only: the date and its space, `--{id8}`, a collision suffix (below) and `.md` are added after it and are not counted, so a whole file name can be longer than 100 bytes. Nothing else is cut: the `title` value in the frontmatter and the displayed title keep their full length.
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

**Validity.** The file is **invalid** when it is not JSON, when a value in it lies inside more than 256 nested arrays and objects, when any object in it has the same member name twice (JSON readers disagree on which one wins), when the top level is not an object, when `version` is missing or is not a positive integer written without fraction or exponent (`1`, not `1.0` or `"1"`), when `labels` is missing or not an array, or when an element of `labels` is not an object with a string `name`. Nothing else makes the file invalid.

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

### 5.5 AI skills: `.postapad/skills/<id>.md`

A skill the user edited or added is one Markdown file per skill, `.postapad/skills/<id>.md`, with `<id>` = `[a-z0-9][a-z0-9-]{0,39}` (the skill's `id`; a file whose header says another id is not used). The text is the skill file of `packages/core/src/ai/skill-file.ts` (`postapad-skill` header and prompt body) and is stored byte for byte. Built-in skills ship with the app; a file with a built-in's id overrides it. "Reset" moves the file to the vault's trash (`.postapad/removed/<time>/` in a folder vault). Skills edited before this section existed lived only on the device and are copied here once. `postapad mcp` reads this folder.

## 6. Body conventions

The body is GitHub Flavored Markdown (CommonMark plus tables, task lists, strikethrough, autolinks). Postapad gives meaning to these constructs; all of them are ordinary Markdown in other apps. (Informative: Postapad's editor draws `*` and `**` emphasis with a relaxed flanking rule next to Chinese, Japanese and Korean characters, so `**ITP(약어)**이자` is bold; `_` and `~~` follow GFM. This changes how the text is drawn; in rich text mode the typing rules (E-6) read emphasis the same way, so a `*` typed next to CJK text can be stored differently than under the plain GFM reading.)

**Tables.** Which lines are a table follows GFM. A table starts at a line with a `|` followed by a delimiter row in the same block quote that has as many cells (pipes escaped with `\` do not split cells; a leading or trailing pipe adds none), is indented at most three spaces (a tab reaches column four, so a tab-indented delimiter row is not one), is not a setext underline (`---` alone), and has a `|` itself unless the header line starts with one. The table then takes every following line as a row, also one without a `|`, until a blank line, a line outside its block quote, or a line that starts another block: a heading, a code fence, an HTML block (also a single tag such as `<span>`), a thematic break, a list item (any marker, also `2.` or an empty `-`), a block quote, or indented code (four columns). A line typed right under a table therefore joins it unless a blank line separates them, as on GitHub. Postapad's editor draws tables by the same rule.

**Code notes.** A note is a **code note** when `code` (§3.3) is `true` or a non-empty language id; `false`, an empty string and an invalid value are not. The whole body of a code note is code, read as if it were one code block: it has no checkboxes, labels, note links, quotes, URL links or embeds (§6.5), so nothing in this section finds, counts, indexes, toggles, resolves or renames anything in it (a label rename leaves `[name]` in a code note as it is). Its title is its first non-blank line (§3.5). Full-text search still matches its text, and its frontmatter (topics, color, ...) works as in any note. Removing `code` makes the same body Markdown again.

### 6.1 Checkboxes

GFM task list items: `- [ ] open`, `- [x] done` (`[X]` also counts as done). Toggling a checkbox, anywhere in Postapad, changes only that one character in the source note, writing a space or a lower-case `x`.

### 6.2 Labels

- A **label** is `[name]` where `name` exactly matches (after NFC normalization) a label in the note's label set. Other bracketed text is just text.
- The **note's label set** is the vault's label set (`.postapad/labels.json`, §5.4) plus the note's **local labels**: the names its `labels` key defines (§3.3). A local name equal to a vault label is that vault label. A local label is a label in that note only: it shows, resolves (with stamps, §6.4) and is counted there like any other label, but lists of the vault's labels (hotkey slots, label filters and counts across notes) use only the vault's label set. Making a local label global adds it to `.postapad/labels.json`; the entry may then stay in or be removed from the note's `labels` key without changing what the text means.
- Not a label: text in code spans or code blocks; link text or link references (`[text](url)`, `[text][ref]`, `[text]` when a link reference definition `[text]: ...` exists); images; task list markers (`[ ]`, `[x]`); escaped brackets (`\[name]`); a bracket pair directly inside another one, as in the note link `[[name]]` (§6.3).
- A label is **resolved** when it is inside GFM strikethrough. A `~~` opens strikethrough only when it is left-flanking and closes it only when it is right-flanking (CommonMark's delimiter rules): `~~[긴급]~~한` and `가~~[긴급]~~` are not struck through on GitHub, so their labels are open; whitespace, a line end or punctuation (ASCII punctuation, or a character of a Unicode punctuation category P*, as cmark-gfm reads it) outside the runs, as in `~~[긴급]~~ 한`, `~~[긴급]~~.` or `(~~[긴급]~~)`, keeps them resolved. Other symbols are not punctuation: in `~~[긴급]~~→` and `₩~~[긴급]~~` the labels are open. Resolving writes exactly `~~[name]~~`, and only where that reads back as resolved: a label with a letter or digit right before or after it (`[긴급]한`) cannot be resolved this way, and the command leaves the text unchanged. Unresolving removes that `~~` pair only when it wraps exactly the label. Resolving never deletes the label or the note.
- Example (with labels `중요` and `긴급` defined): `[중요]` is an open label, `~~[긴급]~~` a resolved one, `[maybe]` is plain text. In a note with `labels: [maybe]`, `[maybe]` is a label too.

### 6.3 Links (link convention 1)

Notes link to notes with `[[...]]` and to web pages with ordinary Markdown links. This section has its own number, the **link convention**, so tools can say which rules they follow. It was added within format version 1 (§7): it only gives meaning to text, and nothing in it makes Postapad rewrite a file on its own. Before it, `[[...]]` was plain text; the one visible effect on older files is that `[[name]]` is no longer read as the label `[name]` (§6.2).

Test cases: [`fixtures/links/`](../fixtures/links/) (§6.3.1–6.3.3, 6.3.6) and `note-links.md` in [`fixtures/format/`](../fixtures/format/README.md) (labels).

#### 6.3.1 Note links

```markdown
[[01JFD3Q8ZK7W2N5V9XGMRT4B6C|Shopping ideas]]     id link with display text (what Postapad writes)
[[01JFD3Q8ZK7W2N5V9XGMRT4B6C]]                    id link; the target's current title is shown
[[01JFD3Q8ZK7W2N5V9XGMRT4B6C#Weekend|the plan]]   id link to a heading
[[Reading list]]                                  title link (written by hand or by another app)
```

**Syntax.** A note link is `[[`, the *inside*, and the first following `]]`:

- The inside has no line break and no `[` or `]` unless escaped with a backslash (`\[`, `\]`). Otherwise the text is not a link (for example `[[a]b]]`, `[[a[b]]`, a `[[` with no `]]` on the same line). The opening `[[` must not be escaped: `\[[x]]` is text.
- A backslash before ASCII punctuation escapes it (CommonMark); other backslashes are literal.
- The inside is split at its first unescaped `|`: before it is the **target part**, after it the **text**. The target part is split at its first unescaped `#`: before it is the **target**, after it the **anchor**. Each part has its escapes removed and is trimmed (whitespace as in Terms). An empty text or anchor counts as absent. An empty target means the text is not a link (`[[]]`, `[[ |x]]`, `[[#heading]]`).
- A target that is a ULID (§4, any case) makes an **id link**; its id is compared case-insensitively and written upper case. Any other target makes a **title link**.
- The scan goes left to right. A code span that starts before `[[` hides the link; inside a link, backticks are plain characters. `[[[x]]]` is `[` + the link `[[x]]` + `]`. `![[x]]` is an embed (§6.5, §6.6), not one of the note's links; `\![[x]]` is `!` + the link `[[x]]`.
- In a GFM table row, every `\|` is read as `|` before anything else (as GFM does), so `[[ID\|text]]` in a cell is a link with text.

**Where.** Note links count in paragraphs, headings, list and task items, block quotes and table cells. They do not count in code spans, code blocks (an unclosed fence runs to the end of the note), HTML blocks, autolinks or link destinations.

#### 6.3.2 Quotes

A **quote** of a note is a block quote whose first line holds exactly one note link and nothing else; the following lines of the block quote are the quoted text. A comment on the quote is ordinary text after it.

```markdown
> [[01JFD3Q8ZK7W2N5V9XGMRT4B6C|Shopping ideas]]
> - [ ] light bulbs
> coffee filters

Both are on sale this week.
```

- The first line starts with up to three spaces and `>` (also `>>`), and the line before it is absent or does not start that way. The block quote ends before the next line that does not start with up to three spaces and `>`.
- The quoted text is the lines after the first with one `>` (and one following space) removed. It is a copy: Postapad never writes into the quoted note. To show where the passage is, Postapad looks for the quoted text in the target's body; if it is no longer there, the quote is shown as changed in the source, never deleted or rewritten.
- A link elsewhere in a block quote is an ordinary link.

#### 6.3.3 Writing links

Postapad writes only id links. Autocomplete, the quote command and "copy link" write `[[ID|text]]` with the id upper case and the target's display title (§3.5) at that moment as text.

- The text and the anchor are trimmed; each line break (CR LF, LF, CR, U+0085, U+2028, U+2029) becomes one space. Then `\`, `[`, `]`, backtick and `<` are escaped with a backslash; in the anchor also `|` and `#`. Empty text gives `[[ID]]`.
- In a GFM table row every `|` of the link, the separator included, gets one more backslash (`[[ID\|a\|b]]`), because the table reads `\|` as `|` first.
- A quote is written `> ` + the link, then each quoted line as `> line` (`>` for an empty line), with the note's line ending (§2.2), then a blank line before the comment.
- Converting a title link into an id link is an explicit user command that rewrites only that link.

#### 6.3.4 Resolving links, renaming and deleting

These rules are for apps; they never change a file.

- An **id link** resolves to the note whose `id` matches. A **title link** resolves to the notes whose display title (§3.5) matches after trimming, NFC normalization and case folding (the topic rule, §3.3). Unadopted notes (§4) can be the target of title links only.
- State: `ok` when exactly one note outside the trash matches; `ambiguous` when several do (a duplicate id, §4, or a shared title): the user picks; `trashed` when the only matches are in the trash: shown struck through, opening offers to restore; `missing` otherwise: shown as a broken link.
- An anchor names a heading of the target, compared like titles; when no heading matches, the note opens at the top.
- **Rename.** Changing a title, file name or group never changes any link: id links keep working, title links may stop resolving (they are for compatibility). The text of a link is kept as written; when it differs from the target's current title, Postapad may show the current title next to it. Postapad never rewrites other notes because of a rename. It may offer a command that updates, in the notes the user confirms, the text of links to that note whose text equals the old title.
- **Delete.** A note moved to the trash keeps every link that points to it and every link it holds; links to it become `trashed` and work again after a restore. Postapad never removes a link implicitly.
- Following a link opens the note inside Postapad. Links never navigate the app window (§6.3.6).

#### 6.3.5 Backlinks

The **backlinks** of a note are the note links in other notes outside the trash that resolve to it with state `ok` (a note's links to itself are not backlinks; a title link counts only when it resolves to exactly one note). Like the topic index, the backlink index is derived from note text in memory: it is never written into notes or vault files and can be rebuilt at any time. Where notes or links are listed in order (the matches of an ambiguous or trashed link, backlinks, broken links), they are ordered by the note's id, or its vault path when unadopted, compared as UTF-16 code units, then by the link's position in the note. Each backlink carries the linking note, the link's offsets and its line, so the context can be shown. The link graph (notes as nodes, `ok` links as edges) is derived the same way. A note embed (§6.6) counts here like an id link: it is a backlink of the note it shows and an edge of the graph.

#### 6.3.6 URL links

Links to web pages are ordinary Markdown; this convention adds no syntax for them. Postapad recognizes:

| Kind | Example | URL to open |
| --- | --- | --- |
| inline link or image | `[site](https://example.com)`, `![logo](https://example.com/a.png)` | the destination (`<...>` removed, backslash escapes removed) |
| autolink | `<https://example.com>`, `<me@example.com>` | as written; an email gets `mailto:` |
| bare URL (GFM) | `https://example.com/x`, `www.example.com` | as written; `www.` gets `http://` |
| reference definition | `[ref]: https://example.com` | the destination |

- Inline links follow CommonMark: the destination may be `<...>` or a run without spaces with balanced parentheses (nested at most 32 deep), optionally followed by a title; a link cannot contain another link, while a note link inside link text is kept.
- A bare URL starts at the start of a line or after whitespace, `*`, `_`, `~` or `(`; it is `http://` or `https://` (any case) or `www.`, then a domain of at least two dot-separated parts (ASCII letters and digits, `-`, `_` and non-ASCII characters other than whitespace; the last two parts non-empty and without `_`), up to whitespace, `<`, a backtick or the start of another link. Trailing `?` `!` `.` `,` `:` `*` `_` `~` `'` `"`, an unmatched `)` and an entity-like `&name;` are not part of it. E-mail addresses without `<>` are not links in this convention.
- Nothing in code spans, code blocks or HTML blocks is a link.

**Opening.** A URL may be opened only if it starts with `http://`, `https://` or `mailto:` (any case) and has no control character; anything else (`javascript:`, `data:`, `file:`, relative paths such as `other.md`) is shown as text with its URL visible and cannot be opened. An opened URL always goes outside the app: a new browser tab without access to the app (`noopener`, `noreferrer`) on the web, the system browser on desktop. A click on a link inside a note never navigates the app window.

**No requests.** Postapad does not fetch anything a note points to: no page titles, previews, icons or remote images. A remote image is shown as a link. The optional link preview (off by default) shows only the link text and the URL's host, without fetching. Optional video embeds (off by default, YouTube and Vimeo) load a player only after a click on that embed; the note keeps the plain link. Fetching a link preview, if ever offered, is opt-in, off by default and listed in [SECURITY.md](SECURITY.md).

#### 6.3.7 Split and merge views (informative)

Split and merge are **views**; they add no syntax and never change files.

- **Split view** shows one note as several parts, cut before each heading up to a chosen level (outside code blocks). Editing a part edits that range of the one file.
- **Merge view** shows several notes as one scrolling document, in the order of a selection or of the note links of one note. Each part stays its own file and an edit is saved to that file. Which notes are merged is device-local view state, never stored in notes.

The "Split into notes" command is not a view: it writes ordinary notes (one per chosen part, heading kept) and replaces each moved part in the original by a note embed or note link line (§6.3.3, §6.6). Nothing new is stored.

### 6.4 Resolve stamps

When a checkbox is checked (§6.1) or a label is resolved (§6.2) with a Postapad command, Postapad records when, as a **stamp** right next to the item. A stamp is ordinary text: other apps show it as written, and nothing about the item depends on it.

```markdown
- [x] coffee filters ✅ 2026-12-05T14:02:11+09:00
~~[긴급]~~ ✅ 2026-12-05T14:03:40+09:00 ask about the delivery date
```

This convention was added within format version 1 (§7); Postapad never adds a stamp to a file on its own. The one visible effect on older files is that text with the syntax of a stamp is left out of the derived title (§3.5).

**Syntax.** A stamp is, on one line:

1. one or more spaces or tabs,
2. `✅` (U+2705), optionally followed by U+FE0F,
3. one or more spaces or tabs,
4. a **time**: the longest match at this point of `[0-9]{4}-[0-9]{2}-[0-9]{2}(T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2}))?` (ASCII digits only), that is, a date-time as in §3.3 or a date alone (as some task tools write it, `✅ 2026-12-05`),
5. followed by the end of the line or by a character that is not an ASCII letter or digit. (`✅ 2026-12-05T14:02` is not a stamp: the time without seconds is a date followed by the letter `T`.)

Text inside a code span is never a stamp.

**Which item a stamp belongs to.**

- **Label.** A stamp that starts right after the closing `~~` of a label resolved with exactly `~~[name]~~` (§6.2) belongs to that label.
- **Checkbox.** On the line of a checked task list marker (`[x]`, `[X]`), the last stamp of the line belongs to the checkbox when nothing follows it but spaces and tabs, optionally followed by a single `\` that ends the line (a hard line break), and it does not start right after `~~`. (A stamp right after `~~` can belong to a label, so it never belongs to a checkbox, whatever the label set.)
- Every other stamp is text: one after an open label or an unchecked checkbox (a *left-over* stamp), one followed by more text, one after a wider strikethrough (`~~[a] and [b]~~ ✅ …`).

An item has at most one stamp. Its **resolve time** is the stamp's time as written. A resolved item without a stamp (resolved before stamps existed, by another app, by typing, or with stamps turned off) has no known time; Postapad shows no time for it and never adds one later. Open items have no resolve time.

**Writing.** Only the commands that check, uncheck, resolve and unresolve (clicking a checkbox, the check command, the label commands, the label and checkbox views) write or remove stamps. Typing, loading, saving, scanning and switching modes never do.

- **Checking** writes the `x` (§6.1) and inserts a space, `✅`, a space and the current time (a date-time written as in §3.3) at the end of the task line, before its tail: the trailing spaces and tabs of the line, or, when there are none and the line ends in an odd number of backslashes, the last backslash and the spaces and tabs before it (`- [ ] milk \` gives `- [x] milk ✅ <time> \`). The tail never reaches back over the task list marker (`- [ ] ` gives `- [x] ✅ <time> `), so the stamp always starts with the space it writes.
- **Resolving** writes `~~[name]~~` (§6.2) and inserts a space, `✅`, a space and the current time right after the closing `~~`.
- A left-over stamp where the new one would go (the last stamp before the tail of the task line, or a stamp right after the label) gets the new time instead: only its time text is replaced. The checkbox's own stamp is not a left-over stamp of a label before it: resolving `[idea]` in `- [x] pay [idea] ✅ 2026-12-04` inserts a new stamp after the `~~`, and the checkbox keeps its own.
- **Unchecking** and **unresolving** remove the item's stamp, from its first space or tab to the end of its time, together with the state change.
- A stamp is written, replaced or removed only if the result reads back with the item in its new state and its new stamp (or none) and every other checkbox and label with its state and stamp unchanged. Otherwise only the state changes (§6.1, §6.2), and a stamp that could not be removed stays as text. For example, checking `- [ ] pick up ~~[중요]~~` writes only the `x`, because a stamp there would belong to the label; resolving `[idea]x` writes nothing: the stamp would be followed by a letter, and `~~[idea]~~x` alone is not strikethrough (§6.2).
- **Stamps off.** Stamps are a device setting, on by default. When it is off, checking and resolving write only the state, and a left-over stamp where the new one would go then reads as the item's. Unchecking and unresolving still remove the item's stamp.

Checking an item and unchecking it again therefore gives back the original bytes, and so do resolving and unresolving, except where a left-over stamp was reused (it is removed with the state).

**Display.** In the formatted and rich text modes Postapad may draw a stamp as a short time in the device's language and time zone; the file keeps the text as written. Deleting a drawn stamp deletes the whole stamp, from its first space or tab to the end of its time.

Test cases: the `stamps` section of [`fixtures/format/manifest.json`](../fixtures/format/README.md).

### 6.5 Embedded text files

```markdown
Notes from the call:

![[meeting notes.txt]]
```

The line `![[meeting notes.txt]]` shows the text file `meeting notes.txt`, attached to this note, inside the note, where it can be read and edited. The file is an **attachment** of the note: its bytes are kept next to the note, never copied into the note text. Test cases: `embeds.md` and the `embedWrites` cases in [`fixtures/links/`](../fixtures/links/), and `title-embed.md` in [`fixtures/format/`](../fixtures/format/README.md).

**Syntax.** An embed is `!` directly followed by what would otherwise be a note link (§6.3.1): `![[`, the *inside*, and the first following `]]`. The inside follows the note link rules (no line break; `[` and `]` only escaped), and embeds count in the same places as note links (not in code spans, code blocks, HTML blocks, autolinks or link destinations).

- An embed whose inside, read as the inside of a note link (§6.3.1: split at the first unescaped `|` and `#`, escapes removed, trimmed), has a ULID as its target is a **note embed** (§6.6). Every other embed is an **attachment embed**, the subject of this section.
- The inside of an attachment embed, with backslash escapes removed and trimmed (whitespace as in Terms), is the attachment **name**. `|` and `#` have no special meaning in it. An empty name means the text is not an embed (`![[]]`, `![[ ]]`).
- An attachment embed is never a note link: it does not count as a link, a backlink or a label.
- An embed is a **block embed** when its line is paragraph text (not a heading, table row, list item or block quote line; not a line of a setext heading, its underline included; not a lazy continuation line of a list item or block quote) and holds nothing else: only spaces and tabs before the `!`, only whitespace after the `]]`. Postapad shows a block embed as a box with the file's text. Any other embed is shown as written.

**Which file.** The name refers to an attachment of the note that holds the embed: in a folder vault the file `attachments/<note id>/<name>` (§5.1); in the browser the attachment stored with the note under that name; in an export of all notes, `attachments/<note id>/<name>` in the archive. Names are compared exactly; when no attachment has exactly that name, the one whose name is equal after NFC normalization and case folding (the collision rule of §5.3) is used. A valid name is one file name: not empty, at most 255 UTF-8 bytes, no `< > : " / \ | ? *` and no control characters, no whitespace at either end, not starting with `.` and not ending with `.`, and not a Windows device name (§5.3 step 6, compared on the part before the first `.`). An embed whose name is not valid, or whose attachment does not exist, is shown as missing; the line is kept as written.

**Text.** An attachment whose bytes are valid UTF-8 is shown as text and can be edited in place. Saving writes exactly the edited text: line endings (LF, CRLF, lone CR, mixed; new line breaks follow §2.2), a BOM, a missing final newline and the Unicode form are kept, and only the edited range changes. Bytes that are not valid UTF-8 are never decoded and rewritten; such a file is not shown inline. Postapad reads only the note's own attachments: an embed never fetches anything (§6.3.6).

**Writing.** Inserting a text file stores it as an attachment of the note and writes the embed as a line of its own:

- The name comes from the file's own name (without its folder), after dropping leading whitespace and dots. When it has a `.` followed by 1 to 15 UTF-16 code units, that last part is the extension: it is normalized to NFC and loses its whitespace, `< > : " / \ | ? *` and control characters, and the part before the `.` is cleaned like a title (§5.3 sanitizing, steps 1–7). Otherwise the whole name is cleaned like a title. When the note already has an attachment whose name collides (§5.3 collisions), ` (2)`, ` (3)`, ... goes before the extension.
- A name that is a ULID (§4, any case, after trimming) collides as if the note had an attachment of that name, so it gets ` (2)`: the embed must not read as a note embed.
- In the embed, `\`, `[`, `]`, backtick and `<` of the name are escaped with a backslash. When the part of the name before its first `#`, trimmed, is a ULID, that `#` is escaped too (`![[01JFD3Q8ZK7W2N5V9XGMRT4B6C\#2.txt]]`), for the same reason. Nothing else is changed.
- The embed line goes after the line holding the caret (on an empty line: that line), with the line ending of that line (§2.2).

**Keeping data.** Removing or changing an embed line never deletes the attachment: attachments are deleted only with their note, when it is deleted from the trash. Several embeds may show the same attachment.

### 6.6 Note embeds

```markdown
# The whole report

![[01JFD3Q8ZK7W2N5V9XGMRT4B6C|Part 1: background]]

![[01JFD3Q8ZK7W2N5V9XGMRT4B6D#Results|Part 2: results only]]
```

A **note embed** shows another note, or one section of it, inside this note as if its text were written here (transclusion). This helps to write one long text as several notes. The text stays in its own note: the embedding note holds only the embed line, and nothing is copied. Test cases: the `noteEmbeds` section of [`fixtures/links/manifest.json`](../fixtures/links/).

**Syntax.** A note embed is an embed (§6.5) whose inside, read as the inside of a note link (§6.3.1), is an id link: `![[ID|text]]`, `![[ID]]`, `![[ID#heading|text]]`. Its **id**, **anchor** and **text** are those of that link. Title targets do not make note embeds: `![[Reading list]]` is an attachment embed.

- A note embed is a **block note embed** when its line holds nothing else (only spaces and tabs before the `!`, only whitespace after the `]]`), it is indented at most three spaces, and it is paragraph text at the top level of the body: not a heading or table row, and not inside a list item or block quote (also not as a lazy continuation line of one). Only block note embeds show the other note; any other note embed is shown as a link to it.
- A note embed resolves like an id link (§6.3.4) and counts as a backlink and a graph edge (§6.3.5). It is not one of the note's note links (§6.3.1), never a quote (§6.3.2), and its `[` `]` are not a label.

**Content.** The content of a block note embed whose target resolves with state `ok` is:

- without an anchor, the target's body (the text after its frontmatter block, §3.1);
- with an anchor, the target's **section** of that heading: take the first heading at the top level of the target's body (ATX or setext; not in a code block, HTML block, list item or block quote) whose title text (§3.5: inline markup removed, trimmed) equals the anchor after trimming, NFC normalization and case folding (as in §6.3.4); the section runs from the start of that heading's first line to the start of the next such heading of the same or a higher level (ATX: as many or fewer `#`; a setext heading with `=` is level 1, with `-` level 2), or to the end of the body;
- for a target that is a code note (§6), its body as one fenced code block (see flattening); a code note has no sections.

A block note embed is **expanded** (its content shown, printed or flattened in its place) only when all of these hold; otherwise it is shown as a link, with the reason:

1. the target resolves with state `ok` (not missing, ambiguous or trashed, §6.3.4);
2. with an anchor, a matching heading exists;
3. the target is neither the note being shown nor a note whose embed is already being expanded around this one (no loops: a note that embeds itself, or `A` → `B` → `A`, shows the inner embed as a link);
4. its **depth** is at most 5: an embed in the note being shown has depth 1, an embed in that embed's content depth 2, and so on;
5. fewer than 500 embeds have been expanded for the note being shown, counted in text order, where an embed's content is expanded before the embeds after it.

These rules are the same for showing, printing and flattening, so all three agree.

**Editing.** Changing the shown content changes the target's file, never the embedding note (as in the merge view, §6.3.7). Postapad may show the content read-only with a command to open the target; checking a checkbox or resolving a label in the content changes the target (§6.1, §6.2, §6.4). Removing or editing the embed line never changes or deletes the target. Postapad writes a note embed only by command (embed a note; turn a note link that is alone on its line into a note embed by adding `!`, or back by removing it); its text follows the link writing rules (§6.3.3).

**Flattening.** Exporting or printing a note "with embedded notes" uses its **flattened** body: each expanded block note embed replaced by its content, so the result reads as one document. Flattening gives a new text; it never changes a stored file.

1. The **result line ending** is the first line ending in the body of the note being flattened (the outermost one), or LF if it has none. It is used at every depth.
2. The content is first flattened itself by these rules (depth, loop path and count continue from the embed; the line before and after in step 4 are those of the content's own note). Then its leading and trailing blank lines are dropped and each of its line endings becomes the result line ending, so it does not end with a line ending. If nothing is left, the content is **empty**.
3. The content of a code note is a fence of backticks, one longer than the longest run of backticks in its body and at least three, followed by the note's language id when `code` is a string; the result line ending; the body with its line endings changed to the result line ending and its trailing line endings and blank lines dropped; the result line ending; the same fence.
4. The embed's line is replaced, from the start of the line through its line ending (or to the end of the body if it has none), by: the result line ending when the line before exists, is not blank and is not itself an expanded embed line (so a blank line separates them); the content; the result line ending when the embed line had a line ending; and one more result line ending when the line after exists and is not blank. When the content is empty, the line and its line ending are removed and nothing is added.
5. Embeds that are not expanded stay as written. Every other byte of the body is kept.

Heading levels of the content are kept as written.

### 6.7 Dates: due and start

```markdown
- [ ] send the draft 📅 2026-12-10
- [ ] prepare the slides 🛫 2026-12-07 📅 2026-12-11T17:00:00+09:00
- [x] book the room 📅 2026-12-05 ✅ 2026-12-04T18:20:11+09:00
[긴급] call the bank about the card 📅 2026-12-08
## Release 1.0 🛫 2026-12-01 📅 2026-12-20
```

A **date mark** at the end of a line gives that line a due date (`📅`) or a start date (`🛫`); task tools in other apps use the same signs. A whole note gets them with the `due` and `start` keys (§3.3). Like stamps (§6.4), date marks are ordinary text: other apps show them as written. This convention was added within format version 1 (§7); Postapad never adds a date mark on its own. The one visible effect on older files is that text with the syntax of a date mark is left out of the derived title (§3.5). Test cases: the `dates` section of [`fixtures/format/manifest.json`](../fixtures/format/README.md).

**Syntax.** A date mark is, on one line:

1. one or more spaces or tabs: all of the spaces and tabs before the sign, so a date mark starts at the start of the line or after a character that is neither,
2. a **sign**: `📅` (U+1F4C5, due) or `🛫` (U+1F6EB, start), optionally followed by U+FE0F,
3. one or more spaces or tabs,
4. a time, as in a stamp (§6.4 steps 4 and 5): a date or a date-time, followed by the end of the line or by a character that is not an ASCII letter or digit.

Text inside a code span is never a date mark.

**Which lines.** Date marks count on the lines of paragraphs, headings and list items, also inside block quotes. They do not count in code blocks, HTML blocks, table rows, the frontmatter or a code note (§6). On such a line:

- The **tail** is as for checking (§6.4): the line's trailing spaces and tabs, or, when there are none and the line ends in an odd number of backslashes, the last backslash and the spaces and tabs before it.
- The **end stamp** is a stamp (§6.4 syntax) that ends where the tail starts and does not start right after `~~`, if there is one. The **mark position** is the start of the end stamp, or else the start of the tail.
- The **date run** is found from the mark position leftwards: the date mark that ends exactly there, then the date mark that ends exactly where that one starts, and so on. It stops when no date mark ends there, or before a date mark whose sign is already in the run.
- The line's **due** is the time of the `📅` mark of its date run, its **start** the time of the `🛫` mark; without such a mark it has none. Every other date mark is text: one followed by other text, or a second mark of the same sign further left.

A line with a due or a start is a **dated line**. When it is the first line of a task list item, its dates are the task's; otherwise they are the line's (with the labels on it, or the section of a heading). A note's own dates are its `start` and `due` keys.

**Times.** A date (`2026-12-10`) is a whole calendar day in the reader's time zone: due on the 10th is due until the end of the 10th wherever the reader is. A date-time names one instant (its offset says where it was written) and is shown in the reader's time zone. A time that is not a real date or date-time (the calendar rule of §3.3, for example `2026-02-30`) stays as written and gives no date: the mark still belongs to the date run, but the line has no due (or start) from it.

**Writing.** Only commands that set, change or clear a date (a date picker, moving an item in a calendar) write date marks. Typing, loading, saving, scanning and switching modes never do.

- Setting the due of a line that has one replaces only its time text. Otherwise a space, `📅`, a space and the time are inserted at the mark position. Setting the start replaces only its time text, or inserts a space, `🛫`, a space and the time right before the line's due mark if it has one, else at the mark position. So a checked task keeps its stamp last: `- [x] a ✅ <time>` gets `- [x] a 📅 2026-12-10 ✅ <time>`.
- The time written is a date (the day picked) or, when a time of day is picked, a date-time written as in §3.3 (whole seconds, the device's offset at that instant).
- Clearing removes the mark from its first space or tab to the end of its time.
- A date mark is written, replaced or removed only if the result reads back with the line's due and start as intended, and every other line's dates and every checkbox and label (state and stamp, §6.4) unchanged. Otherwise nothing changes.
- Checking a task with a due puts the stamp after the date run (§6.4): `- [ ] a 📅 2026-12-10` checked gives `- [x] a 📅 2026-12-10 ✅ <time>`.
- `start` and `due` in the frontmatter are written by §3.4.

**Display.** In the formatted and rich text modes Postapad may draw a date mark as a short date in the device's language and time zone; the file keeps the text as written. Deleting a drawn mark deletes the whole mark, from its first space or tab to the end of its time. Reminders, overdue indicators and calendar views are device features: nothing about them is stored in notes.

### 6.8 Recurrence

A task line may carry a rule `🔁 every [N] day|week|month|year[s] [when done]` (lower case, N from 1 to 9999, default 1), written as text in the line before its date run: `- [ ] water plants 🔁 every week 📅 2026-12-10`. The rule is read from the first `🔁` that follows a space or tab, to the next `📅`, `🛫` or `✅` or the end of the line, without trailing spaces and tabs and then one hard-break backslash (`🔁 every day\ 📅 2026-12-10` has the rule `every day`); text that is not such a rule means nothing.

- Checking an open task that has a rule and a valid due inserts, as a new line right above it (same line ending), a copy of the task line, open, without a stamp, with its due moved by one step: the due plus N days, weeks, months or years; or, with `when done`, the day the task was done (the local date of the check, also when no stamp is written) plus the step. A date-time due keeps its clock time and offset as written. A start moves by the same number of days as the due.
- A month or year step that lands on a day the month does not have gives the last day of that month (`2026-01-31` every month: `2026-02-28`).
- Without a rule or a valid due, nothing is inserted. Unchecking never removes the inserted line. The insert is part of the same edit as the check and is written only if the result reads back (one more checkbox, the new one open, the target checked); otherwise only the check is written.

### 6.9 Other

Version 1 gives no special meaning to any other syntax. In particular, other task-tool fields such as scheduled (`⏳`) and priority signs are text.

### 6.10 Math (display convention)

Postapad draws `$...$` and `$$...$$` as math. This is a display convention only: the stored text is the formula as written, nothing in the file marks it, and other readers show the dollar signs. A setting turns the drawing off; the text between dollar signs is then read as ordinary Markdown (emphasis, links).

- Inline `$x$` and `$$x$$`: the content is not empty or only blanks, holds no blank line or backtick, and is at most 4000 characters. For `$x$` the opening `$` is not followed by whitespace, and the closing `$` is not preceded by whitespace and not followed by an ASCII digit; `$$x$$` has no spacing rule (it is drawn display-style). So `$5 and $6` and `$5/$6` are text, `$x$이다` is math. `\$` is a literal dollar sign, inside and outside a formula. `$$` is not an inline opener.
- Block: two lines that hold only `$$` (at most 3 spaces of indent each), at the top level of the note, with the formula between them and no blank line. Inside a quote or a list item there is no block form: `$$ ... $$` there is the inline form above, so it must not hold a blank line either. A `$$` line that is never closed is text.
- Never math: code spans and code blocks, HTML, link destinations, autolinks, bare addresses, note links and embeds, and the frontmatter.
- The label, link and date rules of the other sections still read the text as it is, so a `[label]` written inside a formula counts as a label.
- A formula the renderer cannot read is shown as its source. Links and raw HTML in a formula (`\href`, `\url`, `\html...`) are not followed.

## 7. Versioning

- The format version is the frontmatter `postapad` key. This document is version **1**. A file without the key is read as version 1.
- **No version change** for: new optional keys, new color or shape names, new optional body conventions that do not change the meaning of existing text. Older readers keep the unknown keys, so files stay safe.
- A body convention with its own number, such as the link convention (§6.3), raises that number when its rules change incompatibly; the format version stays unless file bytes or round-trip rules are affected.
- **New version** for anything that changes the meaning or syntax of existing keys or text, or the round-trip rules.
- A reader that sees a higher version than it supports, or a `postapad` value that is not a positive integer, **must** open the file read-only and never rewrite it. (This overrides the "invalid value behaves as absent" rule of §3.3 for this key.)
- Postapad writes `postapad: 1` when it adopts or creates a note. It never lowers a version.

## 8. For LLMs processing this file

- The file is one note. Text between the first two `---` lines at the very top is YAML metadata; everything after is the note body in Markdown.
- `id` identifies the note. Never change or invent it for an existing note; to refer to a note, use its `id`, not its file name or title.
- Keep every key you do not understand, exactly as written. Do not reorder keys or reformat YAML.
- Booleans are `true`/`false`; dates look like `2026-12-05T13:20:00+09:00`.
- Keep the file's line endings (CRLF stays CRLF) and do not normalize whitespace or Unicode.
- `[name]` may be a label (a tag inside text, often Korean such as `[중요]` "important" or `[긴급]` "urgent"). `~~[name]~~` means the label was resolved; it is still part of the note. To resolve a label, wrap it in `~~`; never delete it. A letter or digit right before `~~[` or right after `]~~` breaks the strikethrough (`~~[name]~~한` is not resolved).
- Bracketed text is a label only when its name is in `.postapad/labels.json` or in the note's own `labels` key (labels for that note only); tools must not treat other `[...]` text as labels. Keep the `labels` key as written.
- `- [ ]` / `- [x]` are open / done checkboxes.
- ` ✅ 2026-12-05T14:02:11+09:00` at the end of a done task line, or right after a resolved label `~~[name]~~`, records when it was checked or resolved (§6.4). Keep it when editing. When you check a box or resolve a label you may add one with the current time; when you uncheck or unresolve, remove that item's stamp too.
- `[[ID|text]]` links to the note whose `id` is `ID`; the text is only a label for readers. To link to a note, write its id, never its file name. Keep links and their ids as they are when editing; do not "fix" a link by replacing the id with a title. `[[Some title]]` is a weaker link by title.
- A block quote that starts with a line holding only `[[ID|title]]` quotes that note; the text after the quote is a comment on it.
- `![[name]]` (with `!` and a file name) is not a link: it shows the note's attached file `attachments/<note id>/<name>` inside the note. Keep it as written; deleting the line does not delete the file. To edit the embedded text, edit that file.
- `![[ID|text]]` (with `!` and a note id) on a line of its own shows the note with that `id` (or, with `#heading`, that section) here, as if its text were written in this place (§6.6). Its text is not in this file: to change it, edit the note with that id. To read the whole document, read the embedded notes in place of these lines.
- ` 📅 2026-12-10` and ` 🛫 2026-12-07` at the end of a line give it a due and a start date (§6.7); the keys `due` and `start` do so for a whole note. A date without a time is a whole day in the reader's time zone. Keep them when editing; to change a date, change only its text, and keep a ` ✅ …` stamp after them.
- The folder a file is in is its group; there is no group key. `overview: true` marks the note as that folder's overview page; keep it as written.
- `.postapad/labels.json` lists the label names (§5.4). When editing it, keep members you do not understand and the order of entries; never delete it to "fix" it.

## 9. Known limitations

- Emphasis next to CJK text: GitHub and other CommonMark renderers do not bold `**…)**이자` (a closing `**` after punctuation and before a letter); Postapad's editor, print view and embed boxes do.
- Math (§6.10): Other apps show `$...$` as text or draw it by their own, slightly different rules; Postapad's editor, print view and embed boxes draw it as math. A `[label]` inside a formula is still a label.
- A Markdown file from another app that starts with a thematic break `---` and has another `---` line later is read as having frontmatter (the same rule other frontmatter tools use). If that block is not a YAML mapping it is treated as invalid frontmatter (§3.2): kept and shown, never adopted automatically.
- When Postapad changes a multi-line value of a known key, comments inside that value are not kept.
- A YAML document-end marker `...` does not close the frontmatter; a `...` line inside it makes the frontmatter invalid (§3.2).
- Postapad reads a YAML subset (§3.2): rarer valid YAML layouts are treated as invalid frontmatter, which is kept but not adopted or edited.
- The title part of a file name is cut at 100 bytes; very long titles are only fully visible in the note itself.
- Resolve stamps (§6.4): a task line that ends in `~~` gets no stamp when checked; text typed after a checkbox stamp turns the stamp into ordinary text, because it must end the line; a stamp records only the last check or resolve, not earlier ones.
- Embeds (§6.5): other apps show `![[name]]` as text or, like Obsidian, look the name up in the whole vault instead of the note's own `attachments/<note id>/` folder. An embedded text file is edited as a whole file; two devices editing the same attachment at once keep the last save.
- Note embeds (§6.6): other apps show `![[ID|text]]` as text or, like Obsidian, as a missing file, because they look embeds up by file name; export with embedded notes for a self-contained file. Title targets (`![[Some title]]`) are attachment embeds, not note embeds. Heading levels of embedded content are not adjusted. An unclosed code fence at the end of embedded content runs on in a flattened text.
- Dates (§6.7): only date marks at the very end of a line count, so text typed after them turns them into plain text; dates on a later line of a task list item belong to that line, not to the task; recurrence and other task-tool fields are text, so checking a recurring task does not create the next one.
- Links (§6.3): title links break when the target's title changes; relative Markdown links to files (`[x](other.md)`) and bare e-mail addresses are not followed; a note link in the first line of a note is part of its derived title as written.

## Appendix A. Test corpus

Machine-readable cases for this document live in `fixtures/format/`, for `.postapad/labels.json` (§5.4) in `fixtures/labels/`, and for links (§6.3) and embeds (§6.5, §6.6) in `fixtures/links/`. In `fixtures/format/`, `manifest.json` indexes parse, round-trip, edit, value-quoting, file-name, collision, resolve-stamp (§6.4, in `stamps/`) and date (§6.7, the `dates` section) cases, and `manifest.schema.json` / `expected.schema.json` are their JSON Schemas. The links manifest has a `noteEmbeds` section for §6.6. Offsets and lengths in the corpus are UTF-16 code units. The layout, case naming and the meaning of each edit operation are described in [`fixtures/README.md`](../fixtures/README.md). Every implementation of this format must pass the whole corpus.
