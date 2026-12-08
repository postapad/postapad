# Plugin item operations corpus

Contract: [`docs/PLUGINS.md`](../../docs/PLUGINS.md) section 6 (items, fingerprints, guarded operations). Implementations: `packages/core/src/content/item-ops.ts` and `crates/postapad-core/src/content/item_ops.rs`; both run every case of `cases.json`.

`cases.json` has one `noteId` used for every case and four sections. Note texts are JSON strings, so line endings, the BOM and Korean text are exact.

| Section | A case passes when |
| --- | --- |
| `fingerprints` | `itemFingerprint(noteId, line, text)` equals `fp`. The value is `<noteId>:<line>:<first 8 bytes of SHA-256 of the UTF-8 line text, lower-case hex>`; plugins treat it as opaque, but both implementations must produce the same string. |
| `items` | `noteItems(noteId, text, labelSet)` gives exactly `items` (in order; `checked` only on `checkbox` items), and each item's `fp` is the fingerprint of body line `line` of `text`. |
| `apply` | `applyItemOps(text, ops, {noteId, labelSet, at})` gives `output` exactly; or, for a refused batch, `status`, `reason` and `op` (absent `op`: the note as a whole was refused). |
| `keys` | `noteKeyValues(parseNote(text))` equals `keys` exactly: the frontmatter keys the format does not know, scalar values only (string, boolean, safe-integer or finite number); nulls, lists, maps, unsafe or non-finite numbers are left out. |

Ops are the plugin API ops with one change: instead of a fingerprint they name a body line (0-based, after the frontmatter). The runner turns `"line": n` into the fingerprint of body line `n` of the case's `text` (for `setDates`, into `target`; `"target": "note"` stays), and `"staleLine": {"line", "text"}` into the fingerprint of that line with a different, old text. `setNoteKeys` keys are applied in ascending key order.

Reasons: `fingerprint` (stale); `invalid-utf8`, `unsupported-version` (read-only); `code-note`, `not-a-checkbox`, `no-label`, `protected-key`, `invalid-value`, `invalid-frontmatter`, `invalid-id`, `unsafe-edit` (failed).
