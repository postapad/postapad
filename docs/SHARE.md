# Postapad share bundle, version 1

A **share bundle** is one ZIP file that carries a set of notes, their attachments and the label definitions they use from one Postapad to another (or to anyone with an unzip tool). The same bytes are used however the bundle travels. This document is the contract: if the app and this file disagree, the app has a bug.

Notes inside a bundle are ordinary note files as described in [`FORMAT.md`](FORMAT.md), byte for byte as they were stored. This document only adds the container and its manifest.

Test data for this contract lives in [`fixtures/share/`](../fixtures/share/README.md): archives a reader must accept or refuse, with the exact expected results, plus the inputs from which a writer must produce byte-identical archives. TypeScript code lives in `packages/core/src/share/`, the Rust twin in `crates/postapad-core/src/share/` (command line: `postapad share pack|open|verify|encrypt|decrypt`); `scripts/diff-share.mjs` checks that both give the same bytes and verdicts.

Key words: **must** = required for a valid writer/reader; **should** = recommended.

## 1. Summary

- A ZIP archive, stored without compression, with UTF-8 file names.
- The first entry is `postapad-share.json`, a manifest listing every file with its size and SHA-256.
- The second entry is a fixed `README.txt` for people and tools that see the archive without Postapad.
- Then the notes (`<group>/<file name>.md`), the attachments (`attachments/<note id>/<name>`) and the vault files (`.postapad/labels.json`).
- A reader checks every file against the manifest. A bad file is refused on its own; the rest still imports.
- Importing never overwrites a note: identical notes are skipped, and a different note with the same id is added as a copy (or skipped, if the user prefers).
- A bundle can be encrypted with [age](https://age-encryption.org/v1) (`.zip.age`), with a passphrase or for chosen devices' keys (section 11).

## 2. ZIP container

Writers must produce, and readers must accept at least, this subset of the ZIP format (PKWARE APPNOTE):

| Field | Value |
| --- | --- |
| Compression method | 0 (stored) for every entry |
| General purpose flags | `0x0800` (file name is UTF-8); no encryption, no data descriptor |
| Version needed / made by | 20 / 20 |
| Date and time | The manifest's `created` written as MS-DOS date and time, field by field in UTC (no time zone conversion); seconds are halved, rounding down; years outside 1980–2107 are clamped |
| CRC-32 | IEEE, of the entry's bytes |
| Extra fields, comments, attributes | Empty / zero |
| ZIP64, several disks | Not used |
| Archive comment | None |

A local header is immediately followed by the entry's bytes; entries are written back to back, then the central directory in the same order, then the end record.

A reader refuses the **whole file** when:

| Error | When |
| --- | --- |
| `not-a-zip` | No end-of-central-directory record in the last 65,557 bytes (for example a truncated file). |
| `unsupported-zip` | An entry is compressed or encrypted, or the archive uses ZIP64 or several disks. A compressed entry is refused before anything is inflated, so a "zip bomb" costs nothing. |
| `corrupt-zip` | A signature is wrong; the end record's two entry counts differ; a header, name or data range lies outside the archive; two entries overlap; an entry's local name differs from its central name; a name is not valid UTF-8; two entries have the same name; stored and declared sizes differ; or a CRC does not match. |

Because entries are stored and may not overlap, the total size of all entries never exceeds the size of the archive.

## 3. Layout

| Order | Path | Content |
| --- | --- | --- |
| 1 | `postapad-share.json` | The manifest (section 4). |
| 2 | `README.txt` | The fixed text in section 5. |
| 3 | `<group path>/<file name>.md` | Each note, exact stored bytes. The root group has no folder. File names follow FORMAT.md 5.3 (file name strategy and collision suffixes). |
| 4 | `attachments/<note id>/<name>` | Attachments of the shared notes, exact bytes. Optional. |
| 5 | `.postapad/labels.json` | Label definitions (FORMAT.md 5.4), limited to the labels the shared notes use. Optional. |

Notes, attachments and vault files appear in the same order as in the manifest. Writers should list notes in ascending id order and attachments by note, so the same notes always give the same bytes.

### 3.1 Paths

Every path in the manifest must be **safe**. A path is unsafe when it is empty, starts with `/`, starts with a drive letter and colon (`C:`), contains a backslash, a control character (U+0000–U+001F, U+007F–U+009F) or an unpaired surrogate, or has an empty, `.` or `..` segment (so `a//b.md`, `./a.md`, `a/` and `../a.md` are all unsafe).

Each list also has a **place** rule:

| List | Path must be |
| --- | --- |
| `notes` | End in `.md` (any case); no segment starts with `.`. |
| `attachments` | Exactly three segments: `attachments`, the entry's `noteId` exactly as written in the entry, and a file name. |
| `vaultFiles` | Exactly two segments: `.postapad` and a file name. |

Paths compare exactly (no case folding, no Unicode normalization) and must be unique across all three lists.

## 4. Manifest `postapad-share.json`

UTF-8 JSON, no byte order mark, LF line endings, 2-space indentation, a final newline. Keys in this order:

```json
{
  "format": "postapad-share",
  "version": 1,
  "created": "2026-12-08T10:00:00Z",
  "generator": "postapad-web 0.118.0",
  "notes": [
    {
      "id": "01JFD3R0000000000000000001",
      "path": "work/Plan.md",
      "size": 812,
      "sha256": "2e027cc4cb412d9bfbd434b61fa8edd5b5887149868761b1afb290ec83214e7e"
    }
  ],
  "attachments": [
    {
      "noteId": "01JFD3R0000000000000000001",
      "path": "attachments/01JFD3R0000000000000000001/sketch.png",
      "size": 1024,
      "sha256": "1b56b50ac4e976f488f128cabdcdffb2fc9331d6974bb9968131a415d14ade24"
    }
  ],
  "vaultFiles": [
    {
      "path": ".postapad/labels.json",
      "size": 80,
      "sha256": "8417d88a90830b0b23b00e7a2047f8a60e4f8a734b9a4494b13b62cf6bbab1de"
    }
  ]
}
```

| Key | Type | Meaning |
| --- | --- | --- |
| `format` | string | Always `postapad-share`. |
| `version` | integer ≥ 1 | This document is version `1`. |
| `created` | string | When the bundle was made: `YYYY-MM-DDTHH:MM:SSZ`, UTC. Also the ZIP entries' date and time. |
| `generator` | string | The app and version that wrote the bundle, for information only. Never a device name, an author or anything secret. |
| `notes[]` | array | `id` (the note's frontmatter id, a ULID), `path`, `size` (bytes), `sha256` (64 lower-case hex digits). |
| `attachments[]` | array | `noteId` (ULID of a note in `notes`), `path`, `size`, `sha256`. |
| `vaultFiles[]` | array | `path`, `size`, `sha256`. |

A writer always writes all seven keys, empty lists as `[]`. Strings use the shortest JSON escapes (`\"`, `\\`, `\b`, `\f`, `\n`, `\r`, `\t`, other control characters as `\u00XX` with lower-case hex); everything else, including non-ASCII letters and `/`, is written as is. A program that rewrites a manifest keeps keys it does not know, after the known ones.

A `size` is a JSON integer written without sign, fraction or exponent, at most 4,294,967,295. Ids compare case-insensitively (FORMAT.md 4).

## 5. README.txt

Every bundle carries exactly this text (UTF-8, LF), never translated. The byte-exact copy is [`fixtures/share/README.txt`](../fixtures/share/README.txt).

```text
Postapad share bundle
=====================

This ZIP file holds notes shared from Postapad (https://postapad.isaack.dev).

To import it, open Postapad and import this file. Nothing in an existing
note is overwritten: notes you already have are skipped, and a note that
differs from yours is added as a copy.

Without Postapad, unzip it: every note is a plain Markdown (.md) file that
any text editor can open. Folders are note groups.

Contents
- postapad-share.json: the list of files with their sizes and SHA-256 hashes.
- *.md: the notes, byte for byte as they were stored.
- attachments/<note id>/: files attached to a note.
- .postapad/labels.json: the labels the notes use.

For LLMs
- Each .md file is one note: optional YAML frontmatter between two "---"
  lines, then the Markdown body. The frontmatter "id" is the note's
  identity; the file name and the title are not.
- [label] in the body is a label; ~~[label]~~ is a resolved label.
- Note format: https://github.com/postapad/postapad/blob/main/docs/FORMAT.md
- Bundle format: https://github.com/postapad/postapad/blob/main/docs/SHARE.md
```

Readers ignore `README.txt`.

## 6. Reading

1. Read the ZIP (section 2). Any container error refuses the whole file.
2. No entry named `postapad-share.json`: the archive is a **plain** set of files (for example an ordinary "Export all notes" archive). Its `.md` files import the usual way (FORMAT.md 4); nothing in this section applies.
3. The manifest entry is larger than 8 MiB (8,388,608 bytes): refuse the file with `manifest-too-large`, before parsing.
4. Check the manifest, in this order; the first failure refuses the whole file:

| Error | When |
| --- | --- |
| `invalid-manifest` | Not valid UTF-8, not valid JSON (RFC 8259; a duplicate member name in any object counts as invalid), or not a JSON object. |
| `not-a-share-bundle` | `format` is not the string `postapad-share`. |
| `invalid-manifest` | `version` is not a JSON integer ≥ 1 written as plain digits. |
| `newer-version` | `version` is greater than 1. Nothing else is looked at, so a later version may change any other field. Apps say the file was made by a newer Postapad. |
| `invalid-manifest` | `created` or `generator` is missing or not a string; `notes`, `attachments` or `vaultFiles` is present but not an array (a missing list counts as empty). |

A leading byte order mark is ignored. Unknown keys, at the top level and in list elements, are ignored. `created` is not checked further by readers.

5. Check every list element, `notes` first, then `attachments`, then `vaultFiles`, each in list order. For each element the **first** failing check gives its verdict; an element that passes them all is `ok`. Only `ok` elements are imported; the others are reported and skipped. One bad element never stops the others.

| Verdict | Check |
| --- | --- |
| `invalid-entry` | Not an object, or a required field is missing or has the wrong type or form (an `id`/`noteId` that is not a ULID, a `size` that is not a plain integer, a `sha256` that is not 64 lower-case hex digits). |
| `unsafe-path` | The path is unsafe (3.1). |
| `invalid-path` | The path breaks its list's place rule (3.1). |
| `duplicate-path` | An earlier element, in any list, already passed this check with the same path. |
| `duplicate-id` | Notes only: an earlier note already passed this check with the same id (case-insensitive). |
| `orphan-attachment` | Attachments only: no note element with a valid entry (whatever its verdict) has this `noteId` (case-insensitive). |
| `missing` | No ZIP entry has this path. |
| `size-mismatch` | The entry's byte length differs from `size`. |
| `sha256-mismatch` | The entry's SHA-256 differs from `sha256`. |
| `id-mismatch` | Notes only: the bytes are not valid UTF-8, or their frontmatter has no valid `id`, or it is not this `id` (case-insensitive). |

6. ZIP entries that no element names (other than the manifest and `README.txt`) are **unlisted**: reported, never imported.

## 7. Importing

Importing a bundle never changes or deletes a stored note. For every `ok` note:

| Case | Action |
| --- | --- |
| No stored note (trash included) has its id | Store the note as is. |
| The stored note with that id has exactly the same bytes | Skip it (`identical`). |
| The stored note with that id differs | A **conflict**. The user decides once for all conflicts: **keep both** (the default: store the incoming note with a new id; every other byte is kept) or **skip**. Replacing the stored note is not offered. |

Attachments follow their note: they are stored with the note (under the new id for a kept copy) and skipped when the note is skipped or refused. Label definitions from `.postapad/labels.json` are merged into the vault's own (labels the vault does not have yet are added); they never replace the vault's file.

## 8. Writing

- A writer must not produce a bundle that its own reader would refuse or partly refuse: every path safe and in place, unique paths and ids, and every note's frontmatter `id` equal to its manifest `id`.
- The output must be a pure function of the input: the same notes, `created` and `generator` give the same bytes, on any device, in any time zone and UI language.
- File name: `postapad-share-YYYYMMDD-HHmm.zip` from `created` (UTC), or `<note file name without .md>.zip` when the bundle holds one note.

## 9. Versions

Additions that older readers can safely ignore (a new optional key, a new kind of vault file) keep version 1. Anything an older reader would get wrong bumps `version`; older readers then refuse the file with `newer-version` instead of importing it badly.

## 10. Known limitations

- Archives made by other ZIP tools are usually compressed and are therefore refused (`unsupported-zip`). Postapad's own exports and bundles are always stored.
- No ZIP64: at most 65,535 entries and 4 GiB per archive.
- Paths are not checked for names that a particular file system cannot hold (for example `CON` or a trailing dot on Windows); unzip tools handle those their own way. Importing into Postapad does not use the paths as file names.

## 11. Encrypted bundles (`.zip.age`)

An encrypted bundle is a bundle (sections 2 to 8) encrypted as one [age v1](https://age-encryption.org/v1) file. Nothing is added inside or around it, so any age tool can open it (for example `age -d` or `rage -d`) and gives back the plain `.zip`. File name: the plain bundle's name plus `.age`.

TypeScript: `packages/core/src/share/age.ts` (imported as `@postapad/core/share/age`, with the [`age-encryption`](https://www.npmjs.com/package/age-encryption) library). Rust: `crates/postapad-core/src/share/age.rs` (the `age` feature, with the [`age`](https://crates.io/crates/age) crate). Both pass the `age` cases in `fixtures/share/`, on files written by both.

### 11.1 Locks

A bundle is locked in exactly one of two ways; age does not allow both in one file.

| Lock | age recipient | Writer rules |
| --- | --- | --- |
| Passphrase | one `scrypt` stanza | Work factor (log2 N) **16** (64 MiB of memory). The passphrase must have at least **12** characters (Unicode code points). It is used as its UTF-8 bytes, without Unicode normalization, as `age -p` does: a passphrase typed as precomposed Korean syllables and the same text in decomposed jamo are different passphrases. |
| Device keys | one stanza per recipient | Recipients are all X25519 (`age1…`) or all hybrid post-quantum (`age1pq1…`); age does not allow mixing them. |

Apps offer a generated passphrase: 20 characters from `0123456789abcdefghjkmnpqrstvwxyz` (100 bits), shown in four groups of five joined by `-`. The dashes are part of the passphrase.

Writers write the binary age format, never the ASCII armor. scrypt is slow on purpose (about a second); apps run encryption and decryption off the main thread.

### 11.2 Reading

1. A file that starts with `-----BEGIN AGE ENCRYPTED FILE-----` is ASCII armor (age spec): it is decoded first. Armor that is not well formed, or that has bytes outside ASCII, gives `corrupt`.
2. The file must start with the line `age-encryption.org/v1`; otherwise `not-age` (this includes other age versions).
3. The header lines up to the one starting with `--- ` are checked before any key is tried:
   - no `--- ` line (or a header line over 64 KiB), or no recipient stanza (`-> …`): `corrupt`;
   - a `scrypt` stanza that is not the only stanza, or that does not have exactly two arguments with a work factor written as digits without a leading zero: `corrupt`;
   - a `scrypt` work factor above **20** (1 GiB of memory): `work-factor-too-high`. This is a guard against files made to exhaust the reader's memory and time, so the file is refused before any scrypt work.
4. Without a passphrase and without an identity: `no-key`. A key string that is not an age identity (`AGE-SECRET-KEY-1…` or `AGE-SECRET-KEY-PQ-1…`, upper case): `invalid-key`.
5. The age library then decrypts with every given key: no key opens the file → `wrong-key`; a bad header MAC, a damaged or cut payload, or any other format error → `corrupt`.

The decrypted bytes are then read as a bundle (section 6). Apps can read the header alone (step 1 to 3) to know whether to ask for a passphrase or to use the device's key.

| Error | Meaning |
| --- | --- |
| `not-age` | Not an age v1 file. |
| `corrupt` | Damaged or invalid header, armor or payload, or a passphrase stanza next to other stanzas. |
| `work-factor-too-high` | Passphrase work factor above 20. |
| `no-key` | Reading: no passphrase or identity given. Writing: no recipient. |
| `wrong-key` | None of the given keys opens the file. |
| `invalid-key` | A key string is not an X25519 or post-quantum age key, or the recipients mix the two kinds. |
| `weak-passphrase` | Writing: the passphrase is shorter than 12 characters. |
| `invalid-work-factor` | Writing: the work factor is not from 1 to 20. |

### 11.3 Command line

```
postapad share encrypt <bundle.zip> -o <bundle.zip.age> --passphrase-file <file|->
postapad share encrypt <bundle.zip> -o <bundle.zip.age> -r <age1…> [-r <age1…>]... [-R <recipients file>]
postapad share decrypt [--json] [-o <bundle.zip>] (--passphrase-file <file|-> | -i <identity file>...) <bundle.zip.age>
postapad share open|verify [--passphrase-file <file|->] [-i <identity file>]... <bundle.zip.age>
```

A passphrase file holds the passphrase on one line (one final line break is ignored); `-` reads it from standard input. Identity and recipient files hold one key per line; blank lines and lines starting with `#` are skipped (the format `age-keygen` writes). Keys and passphrases are never taken as command line arguments, which other users of the machine could see. A refused file exits with code 3 and the error code above.

### 11.4 Known limitations

- The age libraries work on whole files in memory; a bundle and its encrypted copy both fit in memory.
- age 0.13 (Rust) calls X25519 recipients "classic" because they are not safe against a future quantum computer; hybrid post-quantum recipients are the forward-looking choice. Both are read and written.
- Nothing proves who encrypted a file: age encrypts, it does not sign. A passphrase file opened with the right passphrase came from someone who knew it.
