# Import from and export to other note apps

Status: contract for the converters in `packages/core/src/interop/`. Test corpus: [`fixtures/interop/`](../fixtures/interop/README.md).

Postapad imports notes from Obsidian, Notion, Evernote (ENEX), Google Keep, any folder of Markdown files and Flagmark reviews, and exports to Obsidian, ENEX and Flagmark. This document fixes, for each app, exactly which source field becomes which part of a Postapad note (format: [FORMAT.md](FORMAT.md)), what is kept as text, and what is only counted as lost.

Facts about other apps' export formats that could not be checked against current documentation are marked *(unverified)*. A converter that meets such a case in real data follows the rule as written and reports what it could not map; the rule is then corrected here together with a corpus case.

## 1. Scope

| App | Import | Export | Input |
| --- | --- | --- | --- |
| Obsidian | yes | yes | vault folder or `.zip` of it |
| Notion | yes | no (Notion imports Markdown; use the Obsidian or a plain export) | "Markdown & CSV" export `.zip` |
| Evernote | yes | yes | `.enex` file(s). Apple Notes on macOS imports ENEX *(unverified)*, so the same export serves it |
| Google Keep | yes | no (Keep has no import) | Google Takeout `.zip` |
| Flagmark | yes (review `.md` files) | yes (the open note's body) | one or more `.md` files whose first line is a review header (§12) |
| Markdown folder | yes | (the existing Postapad export) | folder or `.zip` of `.md`, `.markdown`, `.txt` files (Joplin "Markdown + Front Matter", Bear, Logseq pages and similar) |

## 2. Common rules

### 2.1 Converters

- A converter is a pure function in `packages/core/src/interop/<app>/` with no DOM, Node or Electron API: input is a list of files `{path, bytes, lastModified?}`, output is a list of **converted notes** plus a **report** (`packages/core/src/interop/types.ts`). The app reads archives and folders, shows the preview, and stores the result.
- Archives are unpacked by the app before conversion. Entries that are themselves `.zip` files are unpacked one level deep into the folder of the same name without `.zip` (Notion splits large exports this way *(unverified)*). Paths use `/`, have no leading `/`, and are kept as written (no normalization) for matching.
- A converted note is a complete note file text: it has a valid upper-case `id`, `created`, `updated` and `postapad: 1`. Converters call `newId()` once for each note that needs a new id, in the **note order** given for each app, and never for a note that keeps an id of its own. The app stores the notes through its import plan: an id that already exists in the vault is a conflict for the user to decide (keep both with a new id, or skip), exactly as for a plain Markdown import. Nothing is written before the user confirms the preview.
- Times: a source time becomes a date-time written as in FORMAT.md §3.3 (whole seconds, the fraction dropped, the device offset `offsetMinutes` of the context). `now` is the import time.
- Converters never execute, render or fetch anything. HTML and XML are read only by the tokenizer of §2.6; nothing goes through `innerHTML`, `DOMParser` or the live document. Link targets are copied as text; Postapad never opens them by itself (FORMAT.md §6.3.6).

### 2.2 Where imports land

Every import goes into a new group `Imported/<App> <YYYY-MM-DD>`:

- `<App>` is fixed English, independent of the UI language: `Obsidian`, `Notion`, `Evernote`, `Google Keep`, `Markdown`.
- `<YYYY-MM-DD>` is the import date at `offsetMinutes`.
- If a group of that name already exists under `Imported`, the name gets ` (2)`, ` (3)`, ... by the collision rule of FORMAT.md §5.3 (`importGroupName`).
- A converted note's `group` is relative to that group (`""` = the import group itself). Folder names from the source are sanitized like titles (FORMAT.md §5.3) when the app creates them.
- Undo of a whole import = trash the import group. Nothing outside it is touched.

### 2.3 Building a note

Notes made from structured data (Notion database rows, Keep, ENEX, the "Other files" note) are built by `buildNoteText(meta, extra, body)`:

- `meta` = the known keys (FORMAT.md §3.3), written by `createNoteText` in canonical order with default values left out (`color: yellow`, `pinned: false`, empty `topics` are not written).
- `extra` = the `<app>-<name>` keys of §2.4, inserted in the order listed in this document right before the `postapad` line.
- `source` = the base name of the input file the note came from (the `.enex`, `.json` or `.csv` file name for notes built from it).
- `body` = the generated Markdown with LF line endings. Generated parts are joined with one blank line between them, and a non-empty generated body ends with exactly one `\n`. A body taken from a source file is used verbatim.
- `title` is written whenever the source has a non-blank title (Keep, ENEX); for Markdown sources only where this document says so.

Markdown files that are already notes (Obsidian, Notion pages, Markdown folders) keep every byte of their text except the frontmatter lines and body spans this document names. They are adopted with `adoptNote(text, {id, created, updated})` and then given the listed keys with one `updateMetadata` call; both follow the placement rules of FORMAT.md §3.4, so existing lines, comments and unknown keys stay byte-exact.

### 2.4 Unmapped fields

- A source field that has no mapping and is a string, a boolean or a list of strings is kept as a frontmatter key `<app>-<name>`: `<app>` is `obsidian`, `notion`, `enex`, `keep` or `markdown`; `<name>` is the field name in NFC, lower case, with each run of characters that are not letters or digits replaced by one `-` and `-` trimmed at both ends (`field` when empty); a name already used in the note gets `-2`, `-3`, ... (`extraKey`). Strings follow the quoting rules of FORMAT.md §3.4, lists are flow style like `topics`, booleans plain. A number is written as the string of its source text. Postapad treats these as unknown keys: it shows nothing for them and keeps them byte-exact.
- Any other value (objects, lists of objects) goes to the report as `{noteId, key, value}` with the value as compact JSON, and counts as `metadata-in-report`. It is not stored.
- Fields that only repeat another field (Keep's `textContentHtml`, a list item's `textHtml`) are ignored without a count.

### 2.5 Attachments and embeds

- An attachment's name is made from the source file name by the attachment naming rule of FORMAT.md §6.5 (`attachmentNameFor`), then made unique within the note (`uniqueAttachmentName`). Embeds are written with `formatEmbed`, always alone on their own line.
- A Markdown image or file link whose destination is a relative path to a file of the import, and which is alone on its line (only spaces and tabs around it), is replaced by `![[name]]` and the file becomes an attachment of the note. The same link elsewhere in a line is kept as written; the file is still attached and `image-link-kept` is counted.
- A file referenced by several notes is attached to each of them (`attachment-duplicated`, counted once per extra copy).
- A reference to a file that is not in the input stays as written and counts as `missing-attachment`.
- Files of the input that no note references and that are not skipped (below) are attached to one extra note, built last, in the import group: `title: Other files`, `created`/`updated` = `now`, no `source`, `sourcePath` `""`, body = one `![[name]]` line per file in path order. Each such file counts as `unreferenced-attachment`. Nothing in the input is silently dropped.

### 2.6 Reading markup (ENML, HTML)

Core has no DOM, and imported markup must never reach one. `tokenizeMarkup(text)` is a small hand-written, non-validating tokenizer:

- Tokens: start tag (lower-case name, attributes in order, self-closing flag), end tag, text, CDATA. Comments, processing instructions, `<!DOCTYPE ...>` and anything after `<!` that is not CDATA are skipped.
- Entities: `&amp;` `&lt;` `&gt;` `&quot;` `&apos;`, decimal and hex character references (a value that is 0, a surrogate or above U+10FFFF gives U+FFFD), and a fixed table of the XHTML named entities ENML allows (at least `nbsp`, `copy`, `reg`, `trade`, `hellip`, `mdash`, `ndash`, `lsquo`, `rsquo`, `ldquo`, `rdquo`, `bull`, `middot`, `euro`, `pound`, `yen`, `cent`, `deg`, `times`, `divide`, `laquo`, `raquo`). Any other `&name;` stays as written. No DTD is read, no external entity is ever resolved, so entity expansion cannot grow the input.
- It never throws: a `<` that does not start a well-formed tag is text, an unclosed tag at the end is text, mismatched end tags are tokens (the tree builder of each converter closes elements up to the matching open one, or ignores an end tag with no open match).
- Limits: nesting deeper than 256 elements is flattened (deeper start tags are ignored, their text kept); one input file larger than 256 MiB is skipped as `too-large`.
- Element and attribute names are compared in ASCII lower case. Elements `script`, `style`, `iframe`, `object`, `embed`, `form`, `head` and their content are dropped (`unknown-element`); event-handler attributes are never read.

### 2.7 Report

The report is shown in the preview before anything is stored and can be copied afterwards. It holds `lossy` counts by code, `skipped` files (`path`, `reason`) in path order, and `fields` (§2.4). Codes are fixed; the app translates them.

| Code | Counts |
| --- | --- |
| `formatting-dropped` | ENML formatting elements dropped (fonts, colours, highlight, underline, sup, sub): one per element |
| `unknown-element` | ENML elements not in the table (content kept), and dropped `script`-like elements |
| `table-flattened` | tables written as lines instead of a GFM table |
| `encrypted-section` | `en-crypt` sections kept as attachments |
| `evernote-link` | `evernote:` links kept as plain links |
| `application-data` | ENEX `application-data` entries not kept |
| `missing-attachment` | references to files not in the input |
| `unreferenced-attachment` | files placed in the "Other files" note |
| `attachment-duplicated` | extra copies of a file attached to several notes |
| `embed-rewritten` | Obsidian embeds whose size or path part was dropped |
| `image-link-kept` | relative image links kept inline (file attached) |
| `invalid-date` | `created`/`updated`/date values that are not valid and were kept as written |
| `notion-relation-as-text` | Notion relation values kept as their display text |
| `notion-link-unresolved` | Notion page links whose target was not in the export |
| `metadata-in-report` | non-scalar source fields kept only in the report |
| `labels-as-text`, `dates-as-text`, `note-links-as-text`, `metadata-dropped` | export: Postapad features the target cannot hold (§8) |

| Skip reason | When |
| --- | --- |
| `ignored-folder` | Obsidian `.obsidian/`, `.trash/`; any folder starting with `.` in a Markdown or Notion import |
| `html-twin` | Keep `.html` file next to a `.json` of the same stem |
| `unsupported-type` | a file the app's rules do not read and no note references |
| `invalid-utf8`, `invalid-json`, `invalid-xml`, `invalid-frontmatter`, `too-large` | the file cannot be read safely; nothing of it is imported |

## 3. Obsidian import

**Input.** A vault: `.md` notes in folders, attachments anywhere, `.obsidian/` settings. **Note order:** `.md` files in path order (UTF-16 code unit order of `path`), then the "Other files" note.

| Obsidian | Postapad |
| --- | --- |
| `x/y/Note.md` | note in group `x/y` |
| file stem `Note` | `title: Note` when the derived title (FORMAT.md §3.5) of the adopted note differs from the stem after NFC; so `[[Note]]` links keep resolving by title |
| file last-modified time | `created` and `updated` when the file has none; `now` without a time |
| file name | `source` (base name) |
| frontmatter `tags` (list of strings, or one string split at commas and whitespace; a leading `#` dropped) | added to `topics`; the `tags` key itself stays as written |
| inline tag `#tag` (`#` at line start or after whitespace, then letters, digits, `_`, `-`, `/`, at least one character that is not a digit; not in code, links, headings' `#` markers, or URLs) | kept in the text and added to `topics` |
| `topics` order | frontmatter tags first, then inline tags in body order, deduplicated after trimming, NFC and case folding (first spelling wins) |
| `aliases`, `cssclasses`, any other key | kept as written (unknown keys) |
| `[[Note]]`, `[[Note#Heading]]`, `[[Note\|text]]`, `[[Note#H\|text]]` | unchanged: the same syntax is a Postapad title link (FORMAT.md §6.3) |
| `![[file.png]]`, `![[sub/file.pdf]]`, `![[file.png\|300]]` | the file (matched as in "Finding files" below) becomes an attachment, and the embed is written `![[name]]`; a size or path part dropped counts `embed-rewritten` |
| `![[Note]]`, `![[Note#Heading]]`, `![[Note\|text]]` where `Note` is a Markdown file of the import | note embed `![[ID#Heading\|text]]` written with `formatNoteLink` plus `!`; text = the given text, else the target as written without the heading |
| `![[Note]]` with no matching file | kept as written, `missing-attachment` |
| `![alt](relative/path.png)` | §2.5 |
| `- [ ] task 🛫 2026-12-09 📅 2026-12-11`, `✅ date` | identical bytes (FORMAT.md §6.7, §6.4) |
| callouts `> [!note]`, `%%comments%%`, ` ```dataview ` blocks, block ids `^abc`, highlights `==x==` | verbatim text |
| `.obsidian/`, `.trash/` | skipped (`ignored-folder`) |
| `.canvas`, other non-Markdown files nobody embeds | "Other files" note (§2.5) |

**Finding files.** For an embed or link target without a folder, the file whose base name equals it (exactly, else after NFC and case folding); with several, the one in the embedding note's folder, else the one with the shortest path, else the first in path order. A target with a folder is matched against the full path relative to the vault root, then relative to the note's folder.

**Postapad-made files** (a valid `id`, a `postapad` key, and an entry in `.postapad/obsidian-export.json` with the same `id`, §7) are restored instead of converted: none of the rules above apply; see §7.

## 4. Notion import

**Input.** Notion's "Markdown & CSV" export: each page is `Title <hex>.md` where `<hex>` is the page's 32 lower-case hex digits after one space; its subpages and files are in the folder `Title <hex>/`; a database is `Name <hex>.csv` (and `Name <hex>_all.csv` in newer exports *(unverified)*; when both exist the `_all` file is used and the other skipped as `unsupported-type`) with one page per row in the folder `Name <hex>/`.

**Note order:** `.md` pages in path order; then, for each CSV in path order, the rows that have no page, in row order; then "Other files".

### 4.1 Pages

| Notion | Postapad |
| --- | --- |
| `Page Title <hex>.md` | one note; `source` = file name |
| folder path | group = each folder name with its trailing ` <hex>` removed (`Team Wiki <hex>/Tasks <hex>/` → `Team Wiki/Tasks`) |
| page body | verbatim, including the leading `# Title` line |
| title | `title: <name without hex>` only when it differs from the derived title |
| `[text](Other%20Page%20<hex>.md)` (relative, percent-encoded) | `[[ID\|text]]` (`formatNoteLink`) when the decoded path, resolved against the page's folder, is a page of the import; else unchanged and `notion-link-unresolved` |
| `![alt](Page%20<hex>/image.png)` and file links | §2.5 |
| `<aside>` callouts, toggles, other inline HTML | verbatim text |
| `created`, `updated` | the file's last-modified time, else `now` |

### 4.2 Databases

A CSV is read as RFC 4180: UTF-8 with an optional BOM (dropped), fields separated by `,`, CRLF or LF row ends, `"` quoting with `""` escapes. Row 1 is the header. Each data row is one note:

- The row's page is the `.md` file in the database folder whose name without ` <hex>` equals the row's first column (the first such file in path order not yet taken by an earlier row). With a page, the note is that page (§4.1: body, group, `source`) plus the row's keys below. Without a page, the body is empty, the group is the database folder without hex, `source` is the CSV file name, `sourcePath` is `<csv path>#row-<n>` (data rows numbered from 1), and `created`/`updated` are the CSV file's time or `now`.
- The page's own property lines (`Status: In progress` under the title) are kept verbatim in the body.

Notion's CSV does not say which type a column has, so the type is read from the values. An empty cell gives no key.

| Column | Detected when | Postapad |
| --- | --- | --- |
| first column | always | `title` when it differs from the derived title (always for a row without a page and a non-empty name) |
| `Tags` (header trimmed, case-insensitive) | always | `topics`: the value split at `, ` |
| checkbox | every non-empty value is `Yes` or `No` | boolean `notion-<column>` |
| date | every non-empty value is a Notion date (below) | the **due column** gives `due` (and `start` for a range); any other date column gives `notion-<column>` with the converted date (a range as `<start>/<end>`) |
| relation | every non-empty value is a list, separated by `, `, of `text (path.md)` where the path ends in ` <hex>.md` (percent-encoded) | `notion-<column>` = the texts joined by `, `; counts `notion-relation-as-text` per row |
| anything else (select, status, multi-select other than Tags, number, text, people, formula, rollup) | | string `notion-<column>` with the value as written |

Extra keys are written in column order.

**Notion dates.** `Month D, YYYY` with an English month name (`December 5, 2026` → `2026-12-05`), optionally followed by ` H:MM AM` or ` H:MM PM` (→ a date-time at `offsetMinutes`, `2026-12-05T15:00:00+09:00`). A range is two of them joined by ` → `. Exports in other date formats *(unverified)* are not detected as dates and stay strings.

**Due column.** The context's `notionDueColumn` picks it: a header name = that column (if it is a date column), `null` = none. Without a choice: the first date column, in column order, whose header trimmed and case-insensitive is `Due`, `Deadline` or `Date`. The preview shows the choice and lets the user change it. A single date gives `due`; a range gives `start` = its first and `due` = its second date.

## 5. Google Keep import

**Input.** A Google Takeout archive; Keep notes are the `.json` files in a folder named `Keep` (usually `Takeout/Keep/`). Field names below are from Takeout exports *(unverified across versions)*. **Note order:** `.json` files in path order. Files outside a `Keep` folder are skipped as `unsupported-type`; `Labels.txt` too (labels come from the notes).

| Keep JSON | Postapad |
| --- | --- |
| `title` | `title` when not blank |
| `textContent` | body, verbatim |
| `listContent[{text, isChecked}]` | one task line per item, `- [ ] text` or `- [x] text`, line breaks in `text` replaced by a space; after `textContent` when both are present |
| `labels[{name}]` | `topics`, in order |
| `color` | `color` by the table below |
| `isPinned`, `isArchived` | `pinned`, `archived` |
| `isTrashed: true` | the note is stored and then moved to the trash (`trashed: true`): nothing is dropped |
| `createdTimestampUsec`, `userEditedTimestampUsec` | `created`, `updated` (microseconds; a missing value gives `now`, a missing `updated` gives `created`) |
| `attachments[{filePath, mimetype}]` | the file of that base name in the same folder becomes an attachment; one `![[name]]` line each, after the text and list |
| `annotations[{source: "WEBLINK", title, url}]` | last part of the body: one line `- [title](url)` per link (title escaped like link text: `\`, `[`, `]`; empty title → `- <url>`); other annotation kinds go to the report |
| `sharees` and other non-scalar fields | report (`keep-sharees`, ...) |
| other scalar fields (for example a future `isFavorite`) | `keep-<name>` |
| `textContentHtml`, `textHtml` | ignored (copies of the text) |
| `<stem>.html` next to `<stem>.json` | skipped, `html-twin` |

Body parts in order, separated by one blank line: text, list, attachment embeds, web links.

**Colours.** Keep's `color` values and the Postapad colour (FORMAT.md §3.6). `keep-color` keeps the original only when the mapping is not exact.

| Keep `color` | Keep shows *(unverified)* | Postapad `color` | `keep-color` |
| --- | --- | --- | --- |
| `DEFAULT` | white / no colour | none (the Postapad default) | none |
| `RED` | coral | `red` | none |
| `ORANGE` | peach | `orange` | none |
| `YELLOW` | sand | none (`yellow` is the default) | none |
| `GREEN` | mint | `green` | none |
| `TEAL` | sage | `teal` | none |
| `BLUE` | fog | `blue` | none |
| `CERULEAN` | storm (dark blue) | `blue` | `CERULEAN` |
| `PURPLE` | dusk | `purple` | none |
| `PINK` | blossom | `pink` | none |
| `BROWN` | clay | `orange` | `BROWN` |
| `GRAY` | chalk | `gray` | none |
| anything else | | none | the value as written |

## 6. Evernote ENEX import

**Input.** One or more `.enex` files: `<en-export>` with `<note>` elements; each note's `<content>` holds an ENML document as CDATA. **Note order:** files in path order, notes in document order. `sourcePath` is `<file>#note-<n>` (1-based per file). A file that is not well-formed enough to find `<en-export>` and its notes is skipped as `invalid-xml`.

### 6.1 Note fields

| ENEX | Postapad |
| --- | --- |
| `<title>` | `title` when not blank |
| `<created>`, `<updated>` (`YYYYMMDDTHHMMSSZ`, UTC) | `created`, `updated`; missing or invalid → `now` (and `invalid-date` when invalid); missing `updated` → `created` |
| `<tag>` (each) | `topics`, in order |
| `<note-attributes><reminder-time>` | `due` (date-time) |
| `<note-attributes>`: `subject-date`, `latitude`, `longitude`, `altitude`, `author`, `source`, `source-url`, `source-application`, `reminder-order`, `reminder-done-time`, `place-name`, `content-class` | `enex-<name>` strings, in this order (dates converted like `<created>`) |
| `<application-data key="postapad-id">` with a ULID | the note keeps that id (re-import of a Postapad export; a duplicate is a normal id conflict) |
| other `<application-data>` | report, `application-data` |
| `<resource>` | attachment: `<data encoding="base64">` decoded (whitespace ignored), name from `<resource-attributes><file-name>`, else `attachment-<n>.<ext>` with `<ext>` from `<mime>` (`image/png` png, `image/jpeg` jpg, `image/gif` gif, `image/webp` webp, `image/svg+xml` svg, `application/pdf` pdf, `audio/mpeg` mp3, `audio/wav` wav, `audio/x-m4a` m4a, `video/mp4` mp4, `text/plain` txt, `text/html` html, otherwise `bin`). `sourcePath` = `<file>#resource-<n>` (1-based per file) |
| resource not referenced by any `en-media` | still attached, `![[name]]` appended at the end of the body, `unreferenced-attachment` |
| Evernote tasks and other newer elements *(unverified)* | report |

`en-media` refers to a resource by `hash` = the MD5 of its decoded bytes in lower-case hex *(unverified that every exporter writes it this way)*; the converter computes MD5 itself (`md5Hex`, a small pure implementation in core) and matches on it.

### 6.2 ENML to Markdown

The ENML text is tokenized (§2.6) and turned into **blocks**. Two neighbouring blocks are separated by a blank line when either of them is a *spaced* block, else by one line break. The body is the blocks joined so, plus a final `\n`.

| ENML | Markdown |
| --- | --- |
| `en-note` | the root |
| `div` | a block of its own (not spaced): Evernote writes one `div` per line |
| `p` | spaced block |
| `<div><br/></div>`, a block holding only `br` | an empty line (an empty non-spaced block) |
| `br` | a line break inside the block; a `br` that is the last thing in a block with text is ignored |
| `h1` ... `h6` | spaced block `#` × level, a space, the inline text |
| `b`, `strong` | `**text**` |
| `i`, `em` | `*text*` |
| `s`, `strike`, `del` | `~~text~~`, with every `[` and `]` inside escaped as `\[` `\]` so a struck `[label]` never reads as a resolved label (FORMAT.md §6.2) |
| `u`, `font`, `span`/`div` style colours, highlight, `sup`, `sub` | the text only; `formatting-dropped` per element (a `span` without style is not counted) |
| `code` (inline) | code span, the fence one backtick longer than the longest backtick run inside |
| `a href="..."` | `[text](href)`; empty text → `<href>`; a destination with a space, `(`, `)`, `<` or `>` is written `<...>` with `<` and `>` percent-encoded; `evernote:` links kept as written and counted `evernote-link` |
| `ul` / `ol` / `li` | spaced block (top level); `- ` or `1. `, `2. ` ... per item; a nested list is indented by the width of its parent item's marker |
| `en-todo checked="true"` / `"false"` at the start of a block or list item | `- [x] ` / `- [ ] ` (a block becomes a task line, not spaced) |
| `li` in a `ul` whose `style` contains `--en-todo:true` *(unverified)* | task item; checked when the `li` style contains `--en-checked:true` |
| `blockquote` | spaced block, each line prefixed `> ` (`>` for an empty line) |
| `hr` | spaced block `***` |
| `pre`, `div` with style `-en-codeblock:true` | spaced block: a fence of backticks (longer than any backtick run inside, at least three), the text with `br` as line breaks and whitespace kept, the fence |
| `table` | spaced GFM table when every row has the same number of cells, no `rowspan`/`colspan`, and cells hold only inline content: first row as header, then `\| --- \|` per column; `\|` in a cell escaped, line breaks in a cell → a space. Otherwise one line per row with the cells joined by ` \| `, `table-flattened` |
| `img` | `![alt](src)` as text; never fetched |
| `en-media hash type` | spaced block `![[name]]` of the matching resource (an `en-media` inside a line splits the line) |
| `en-crypt` | spaced block `Encrypted section, kept as attachment:` and spaced block `![[encrypted-<n>.enc]]`; the attachment holds the original element bytes from `<en-crypt` to `</en-crypt>` (attributes and ciphertext), so it can be decrypted later; `encrypted-section` |
| `script`, `style`, `iframe`, `object`, `embed`, `form`, `head` | dropped with content, `unknown-element` |
| any other element | its content, `unknown-element` |

**Text.** Outside `pre` and code blocks, runs of spaces, tabs and line breaks in text become one space, and a block's text is trimmed of spaces at both ends (U+00A0 from `&nbsp;` is kept). Then text is escaped so it reads back as the same text: `\`, `` ` ``, `*`, `_`, `<`, `~` and `|` (in tables) get a backslash everywhere; `&` gets one when it starts an entity-like run (`&name;`, `&#123;`); at the start of a line, `#`, `>`, `-`, `+`, `=` and a digit run followed by `.` or `)` get one. `[` and `]` are escaped inside strikethrough (above) and when the text node contains `[[`, `]]`, `](` or `][`; other brackets stay, so `[urgent]` written in Evernote becomes a Postapad label.

## 7. Obsidian export

Output: one `.zip` (STORE or DEFLATE; the app decides) with these entries, in this order:

1. Each note at `<group>/<file name>` (the vault file name, FORMAT.md §5.3), in the given order.
2. Each attachment at `attachments/<note id>/<name>`, by note, then in the note's attachment order.
3. `.postapad/obsidian-export.json` (restore map, below).

Trashed notes are not exported. Each note's text is its stored text with exactly these changes:

- **Tags.** When the note has `topics` and no `tags` key, a line `tags: ` + the same flow list is inserted directly after the `topics` line(s), so Obsidian sees them as tags. Postapad reads `tags` back as an unknown key.
- **Id links.** Each note link with an id target (FORMAT.md §6.3) whose note is in the export becomes `[[<target>` + `#anchor` if any + `|text` if any + `]]`, where `<target>` is the target file's stem, or its path without `.md` (`Work/Plan`) when another exported file has the same stem after case folding. Anchor and text are copied as written. Note embeds `![[ID...]]` change the same way. An id link to a note outside the export stays as written.
- **Attachment embeds** stay `![[name]]` when that name is unique among all exported attachments (Obsidian finds files by name); otherwise they become `![[attachments/<note id>/<name>]]`.
- Everything else (frontmatter including `id` and `postapad`, title links, labels, date marks, stamps) is unchanged. Obsidian keeps unknown frontmatter keys.

**Restore map** `.postapad/obsidian-export.json` (Obsidian does not show dot-folders): `JSON.stringify(map, null, 2)` plus `\n`, with

```json
{
  "version": 1,
  "notes": {
    "<zip path>": { "id": "<ID>", "tags": true, "links": [["<written>", "<original>"]] }
  }
}
```

`notes` in export order; `tags` says whether the export inserted the `tags` line; `links` lists every rewritten link and embed in body order as the pair (text written, original text).

**Re-import.** A `.md` file is **Postapad-made** when it has a valid `id`, a `postapad` key, and the restore map in the same import has an entry for its path with the same id (upper case). Such a file is restored, not converted: for each `links` pair in order, the first occurrence of the written text at or after the end of the previous replacement is replaced by the original; if `tags` is true and the `tags` value still equals `topics`, the `tags` line(s) are removed; `attachments/<id>/<name>` files become attachments `<name>` of that note; `newId` is not called; group = the folder. Every other file goes through §3. So export followed by import gives back each note's exact text, group and attachments, also when the user edited other parts of the file in Obsidian.

## 8. ENEX export

Output: one file `postapad-<YYYY-MM-DD>.enex` (date of `now` at `offsetMinutes`), UTF-8, LF:

```
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE en-export SYSTEM "http://xml.evernote.com/pub/evernote-export4.dtd">
<en-export export-date="<now UTC>" application="Postapad" version="1">
<note>...</note>            (one line per note)
</en-export>
```

Times are `YYYYMMDDTHHMMSSZ` in UTC. Each `<note>` has, in this order (the ENEX DTD order):

| Element | Value |
| --- | --- |
| `<title>` | display title (FORMAT.md §3.5) |
| `<content>` | `<![CDATA[` + `<?xml version="1.0" encoding="UTF-8" standalone="no"?>` LF `<!DOCTYPE en-note SYSTEM "http://xml.evernote.com/pub/enml2.dtd">` LF `<en-note>`...`</en-note>` + `]]>`; a `]]>` inside is split as `]]]]><![CDATA[>` |
| `<created>`, `<updated>` | from the keys; missing or invalid → `now` |
| `<tag>` | each topic, in order |
| `<note-attributes>` | `<reminder-time>` from `due` (a date gives 00:00 of that day at `offsetMinutes`), then `<application-data key="postapad-id">ID</application-data>` |
| `<resource>` | each attachment embedded in the body: `<data encoding="base64">`, `<mime>` from the extension (the table of §6.1 read backwards, else `application/octet-stream`), `<resource-attributes><file-name>` |

**Markdown to ENML.** A pure emitter; every piece of text, attribute value and title is XML-escaped (`&amp;` `&lt;` `&gt;` `&quot;`), so text from a note never becomes markup.

| Markdown | ENML |
| --- | --- |
| ATX heading | `<h1>`...`<h6>` |
| paragraph line | `<div>line</div>` (one per line) |
| run of blank lines (not at the start or end) | one `<div><br/></div>` |
| task item `- [ ] x` / `- [x] x` | `<div><en-todo checked="false"/>x</div>` / `checked="true"` |
| list items | `<ul>`/`<ol>` with `<li>`, nested by indentation |
| block quote | `<blockquote>` with a `<div>` per line |
| fenced or indented code | `<pre>` with the text |
| GFM table | `<table>` with `<tr><td>` |
| `**b**`, `*i*`/`_i_`, `~~s~~`, `` `c` `` | `<b>`, `<i>`, `<s>`, `<code>` |
| `[text](url)` with an openable URL (FORMAT.md §6.3.6) | `<a href="url">text</a>`; other URLs: the text |
| `![[name]]` of an attachment | `<en-media hash="<md5>" type="<mime>"/>` and a resource; missing attachment: the text |
| note links and note embeds | their display text, `note-links-as-text` |
| text in label syntax (`[name]`, `~~[name]~~`, not a link; the exporter does not read label definitions) | the text as written, `labels-as-text` per occurrence |
| date marks (FORMAT.md §6.7; stamps are not counted) | the text as written, `dates-as-text` per mark |
| raw HTML, anything else | the text as written, escaped |

Known keys with no ENEX place (`color`, `shape`, `pinned`, `archived`, `labels`, `start`, `code`, `ai-chat`) and unknown keys are dropped: `metadata-dropped` counts each key.

## 9. Markdown folder import

**Input.** `.md`, `.markdown`, `.txt` files in folders; other files only as attachments. **Note order:** note files in path order (files with their own valid id do not take an id), then "Other files".

| Source | Postapad |
| --- | --- |
| folder path | group |
| file with a valid `id` | kept byte for byte (an existing Postapad note) |
| file without `id` | adopted: `created`/`updated` from the file time when absent, `source` = file name |
| frontmatter `tags` (as in §3) | added to `topics`, `tags` kept |
| `title`, `created`, `updated` written by another tool (Joplin) | kept as written; a value that is not valid in FORMAT.md §3.3 (Joplin writes `2026-12-01 09:00:00Z`) is an invalid value: Postapad ignores it and keeps its bytes; counts `invalid-date` |
| inline `#tag` | text only (not a topic; only Obsidian has that convention) |
| relative image and file links | §2.5 |
| dot-folders | skipped, `ignored-folder` |
| invalid UTF-8, invalid frontmatter | skipped with that reason |

## 10. In the app

- **File > Import from** lists Obsidian vault (folder or `.zip`), Notion export (`.zip`), Evernote or Apple Notes (`.enex`), Google Keep Takeout (`.zip`) Markdown folder (folder or `.zip`) and Flagmark review (`.md`), then **Open Flagmark** (§12). **File > Export to** lists Obsidian vault (`.zip`), Evernote or Apple Notes (`.enex`), both exporting every note outside the trash, and Flagmark review (`.md`), which exports the open note.
- Archives are read in the browser (STORE and DEFLATE, no ZIP64, no encryption; total size capped). Nested `.zip` entries are unpacked one level deep (§2.1).
- Picking files only converts them. A **preview** shows the note, attachment and trash counts, the new group, the lossy list (§2.7, in words), the skipped files and, for Notion, the database column used as `due`. Nothing is stored until the user confirms.
- A converted note whose id already exists (trash included) is never written over: the user chooses between keeping both (the imported copy gets a new id) and skipping it.
- After storing, a **report** (copyable) lists what was added, kept, skipped or lost; "Move imported notes to the trash" trashes the whole import group (§2.2).

## 12. Flagmark review

[Flagmark](https://flagmark.isaack.dev) is a browser PDF reviewer that exports one Markdown file per review. The shape below is read from its public description and has not been checked against every file it can write *(unverified)*; a file that does not match is skipped and the rule is corrected here together with a corpus case.

**Input.** `.md`, `.markdown` or `.txt` files (no folders, no archives). A file is a review when its first line is

`# review: <pdf name> · <reviewer names> · sha256:<8 hex digits> · lineAlgo:<n>`

(the names part may be missing or empty; a trailing CR is allowed; a BOM before `#` means it is not read as a review). Other files are skipped: `not-a-review` for text that has another first line, `unsupported-type`, `invalid-utf8`, `too-large` as for the other converters. **Note order:** files in path order; each review takes one `newId()`.

| Source | Postapad |
| --- | --- |
| the whole file text | the body, byte for byte (line endings, final newline and everything after the header included); adopting only adds frontmatter |
| `<pdf name>` | `title: Review: <pdf name>` (fixed English) |
| file name | `source` |
| the 8 hex digits (lower case) | `flagmark-sha256` (§2.4 key `flagmark-sha256`) |
| file time | `created` and `updated` (import time when the file has none) |

Nothing is reported as lost: the body is not read beyond the header, so page blocks (`[1p]`), fenced quotes and the `## Export history` footer stay as text. `[1p]` is label syntax only when the user defines a label named `1p` (FORMAT.md §6.2).

**Import group.** `Imported/Flagmark <YYYY-MM-DD>` like the other imports.

**Importing a review again.** A converted review whose title and `flagmark-sha256` equal those of a stored note outside the trash (the same PDF, found by hash prefix and name) is listed in the preview with a choice: **keep both** (the default: the new review is added as another note) or **update the existing note** (its frontmatter stays, `updated` is set, its body becomes the new file's text, and the old and new texts are saved as revisions first). Nothing is replaced unless the user picks update. A stored note is matched at most once per import.

**Export.** *Export to > Flagmark review* writes the open note's body only, byte for byte, with no Postapad frontmatter, as `<file name>.md` (the usual export file name); importing that file again gives the same body. Frontmatter keys other than `id`, `created`, `updated`, `postapad`, `title`, `source` and `flagmark-sha256` are dropped and counted as `metadata-dropped`. Whether Flagmark itself re-imports every file it exported is not verified.

**Open Flagmark.** *Import from > Open Flagmark* opens `https://flagmark.isaack.dev` in the system browser (a new tab, no access back to the app). Nothing is sent.

## 11. Tests

`fixtures/interop/` holds hand-written synthetic inputs and the exact expected notes; `packages/core/test/interop-fixtures.test.ts` runs every case for every implemented converter, and an Obsidian export case also re-imports its output and expects the input notes back. Expected outputs are written by hand from this document, never generated by the converter under test. Each converter also needs a fuzz test of its parser (random and truncated input never throws and never emits markup it did not read as text).
