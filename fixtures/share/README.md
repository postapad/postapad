# Share bundle corpus

Contract: [`docs/SHARE.md`](../../docs/SHARE.md) (share bundle version 1). Every implementation runs every case in `cases.json`; paths there are relative to this folder.

```
fixtures/share/
  cases.json        every case and its expected result (written by hand)
  README.txt        the exact README.txt bytes every bundle carries
  src/              byte-exact input files of the pack cases (CRLF and a BOM are deliberate)
  good/             bundles a reader accepts fully, and a plain ZIP without a manifest
  bad/              files a reader refuses, wholly or item by item
  age/              encrypted bundles (docs/SHARE.md section 11), written by both implementations
```

The archives and `src/` files are made by `node scripts/make-share-fixtures.mjs`, which has its own small ZIP writer and uses `node:crypto` for SHA-256, so the writers under test are compared with an independent implementation. The encrypted files in `age/` are made by `node scripts/make-share-age-fixtures.mjs`: half by the TypeScript writer, half by `postapad share encrypt`, and the bad ones by editing good ones. age encryption is randomised, so running it again changes the bytes but not the expected results, with one exception: the Rust age library adds a "grease" stanza with a random type (`<random>-grease`) to every file it writes for recipients, and `stanzaTypes` lists it, so after a run copy the new grease types of `rust-x25519`, `rust-pq` and `tampered` into `cases.json`. Expected results are never generated: edit `cases.json` by hand. All files are byte-exact (`.gitattributes`: `fixtures/** -text`).

| Section | A case passes when |
| --- | --- |
| `readme` | `README.txt` equals the README text the writer puts in every bundle. |
| `pack` | Writing `input` (each `source` file's bytes under its `path`, in list order) gives exactly the bytes of `output`. |
| `open` | Opening `file` gives `expect`: `{status: "invalid", error}`; or `{status: "ok", kind: "plain", files}` (entry names in archive order); or `{status: "ok", kind: "bundle", created, generator, notes, attachments, vaultFiles, unlisted}` where each item lists `path` (`null` when absent), `id` / `noteId` (`null` for an `invalid-entry`) and `verdict`, in manifest order, and `unlisted` lists the unnamed entries in archive order. |
| `synthetic` | Build a ZIP (stored, any date) whose only entry is `postapad-share.json` made of `manifestBytes` space bytes (0x20); opening it gives `expect`. These cases test the manifest size limit without an 8 MiB file in the repository. |
| `import` | Open `bundle`, take `existing` as the stored notes (id → SHA-256 of the `source` file's bytes or of `text` as UTF-8), and plan the import with `choice`: the `conflicts` count, the `action` of each `ok` note and attachment (in manifest order), the paths of the `ok` vault files and the `refused` items (`list`, `path`, `verdict`, in list then manifest order) equal `expect`. |
| `age` | For the file `file`: reading its header without a key gives `header` (`{kind: "passphrase", logN}`, `{kind: "recipients", stanzaTypes}` or `{error}`), and every entry of `tries` gives its `expect`: `ok` when decrypting with that `passphrase` and those `identities` gives exactly the bytes of `plain`, or else the error code. An `identities` entry is a name in `ageKeys` (test keys, never used elsewhere) or else the identity string itself. |

`npm run corpus:check` checks this corpus without a bundle reader: every file `cases.json` names exists and every file is named, ids are unique per section, every `pack` output is also an `open` case, every `import` bundle is an `open` case of kind `bundle`, every error, verdict and action is a known code, and every `age` case names existing files, known error codes and known keys.
