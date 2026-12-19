# Postapad plugin API

Status: API `1.2`, manifest version 1. Draft until the first release that loads plugins: it may still change, but every change lands here and in `packages/plugin-api` together.
Audience: plugin authors, the app's plugin runtime, the desktop shell, and the `plugins` repository.

The machine-readable half of this document is the `@postapad/plugin-api` package (`packages/plugin-api`): manifest types and validator, permission model, RPC message schema, item operations, version and safe-mode rules, and an in-memory fake host for unit tests. Where this text and the package disagree, the package's tests decide and this text is fixed.

Contents (API 1.1 additions are marked "1.1" and collected in section 5.7; API 1.2 in section 5.8): 1 Model · 2 Plugin kinds · 3 Manifest · 4 Permissions · 5 RPC · 6 Data access · 7 Sandbox · 8 Versioning · 9 Safe mode · 10 Storage · 11 Packages and installation · 12 Testing with the fake host · 13 Security summary

## 1. Model

- A plugin is a bundle of JavaScript and assets that the user installed. It runs in a **sandboxed frame with an opaque origin**: it cannot reach the app's storage, DOM or cookies, and its own network access is closed (every request it makes goes through the app). That is not a promise of secrecy: a browser has a few ways out that no page policy can close (WebRTC and DNS lookups), so a plugin that can read notes can leak what it reads. Treat a plugin that is not verified as trusted code (section 13).
- It talks to the app (the **host**) only through one `MessagePort`, with typed requests and events (section 5). Every request is validated, checked against the plugin's permissions and rate-limited.
- It reads notes only through a summary snapshot and a change stream, and writes only through **guarded item operations** that change one line or frontmatter key at a time and refuse to act on stale data (section 6).
- Built-in features of the app do not use this API; they register directly with the app. First-party plugins (kanban, gantt, cat, mobile stickies) use exactly this public API.

## 2. Plugin kinds

One mechanism for all plugins; a plugin may combine kinds.

| Kind | Manifest key | Contributes |
| --- | --- | --- |
| view | `contributes.views` | A view in the Views menu, shown in the side slot or a whole pane |
| panel | `contributes.slots` | A strip in a host slot (`sidebar.bottom`) |
| command | `contributes.commands` | Commands, optionally placed in a menu; never a default shortcut |
| importer | `contributes.importers` | File formats in File > Import from (needs `notes.create`) |
| exporter | `contributes.exporters` | File formats in File > Export to |
| skill | `contributes.skills` | Read-only AI skill files, listed under AI skills |

UI contributions need no permission; the install dialog lists them.

## 3. Manifest

`manifest.json` at the root of the package, UTF-8 without a byte order mark, at most **64 KiB**.

```json
{
  "manifestVersion": 1,
  "id": "kanban",
  "name": { "en": "Kanban", "ko": "칸반" },
  "description": { "en": "Board of labels, checkboxes or a note key", "ko": "라벨, 체크박스, 노트 키로 만드는 보드" },
  "version": "1.0.0",
  "api": "1.0",
  "publisher": "postapad",
  "license": "MIT",
  "main": "main.js",
  "permissions": ["notes.read", "items.write", "storage"],
  "net": [],
  "contributes": {
    "views": [{ "id": "board", "title": { "en": "Kanban", "ko": "칸반" }, "placement": ["side", "pane"] }],
    "commands": [{ "id": "kanban.newBoard", "title": { "en": "New board", "ko": "새 보드" }, "menu": "view" }],
    "importers": [], "exporters": [], "slots": [], "skills": []
  },
  "files": { "main.js": "sha256-…", "assets/icon.svg": "sha256-…" }
}
```

| Key | Rule |
| --- | --- |
| `manifestVersion` | `1` |
| `id` | `[a-z][a-z0-9-]{2,39}`. Reserved ids (below) need the Postapad plugin signature. |
| `name`, `description` | Localized string: object keyed by language tag, `en` required; at most 60 / 500 characters per language, no control characters, at most 50 languages. |
| `version` | Semantic version `MAJOR.MINOR.PATCH`, optional pre-release (`1.0.0-beta.1`). |
| `api` | `"major.minor"` of the plugin API the plugin needs (section 8). |
| `publisher`, `license` | Non-empty text, at most 64 characters (`license` should be an SPDX id). |
| `main` | A `.js` or `.mjs` file listed in `files`; loaded as an ES module. |
| `permissions` | Known permission names (section 4), no duplicates. Optional, default `[]`. |
| `net` | Network origins (section 4). Present when `permissions` has `net`, unless `netUser` gives the plugin its servers. At most 20. |
| `netUser` (1.1) | Up to 4 slots `{ id, label }` for a network origin that the user chooses (5.7). `id`: lower case letters, digits and `-`, at most 32 characters; `label`: 1–64 characters, either a string or a map keyed by language with `en` like `name` (`{ "en": "Inbox host", "ko": "받은함 서버" }`); the app shows it in the UI language and falls back to `en`. Needs `permissions` to have `net` and `api` 1.1 or later. |
| `contributes` | Optional; each list optional, at most 50 entries, local ids unique per kind. |
| `files` | Every file of the bundle except `manifest.json`, `signature` and `LICENSE`: relative path → `sha256-<base64>` of the exact bytes (Subresource Integrity form). 1–200 entries. |

Contribution entries:

| Kind | Fields |
| --- | --- |
| views | `id`, `title`, `placement`: non-empty subset of `side`, `pane`; `toolbar?` (1.2): `true` asks for a top-bar button (5.8); `icon?` (1.2): its icon (5.8) |
| commands | `id`, `title`, optional `menu`: one of `file`, `edit`, `view`, `notes`, `insert`, `help` |
| importers | `id`, `title`, `extensions`: 1–20 lower-case extensions with the dot (`".enex"`) |
| exporters | `id`, `title`, `extension` |
| slots | `id`, `slot`: `sidebar.bottom` (a 128 px strip under the note list), `title` |
| skills | `id`, `title`, `file`: a `.md` file listed in `files`, one file per skill, at most 64 KiB |
| settings (1.2) | One object, not a list: `{ title? }`, `title` a localized string of at most 60 characters. Gives the plugin a settings page in Settings > Plugins (5.8) |
| background (1.2) | `true` keeps the plugin's hidden `background` frame running while the plugin is on (5.8). Needs the `net` permission |

- **Local ids** match `[A-Za-z][A-Za-z0-9._-]{0,63}`. The host registers them as `plugin.<pluginId>.<localId>`, so plugins never collide with each other or with built-in commands.
- **File paths** are relative, `/`-separated, segments of `[A-Za-z0-9._-]`, no empty, `.` or `..` segment, at most 200 characters, and no two paths that differ only by letter case.
- **Unknown keys** (top level, in `contributes`, in a contribution entry) are ignored with a warning, so a manifest written for a newer minor version still loads where the API allows it. Everything else that breaks a rule is an error and the package is refused.
- **Bundle caps**: the files listed in `files` total at most **10 MiB** uncompressed; the package has no files besides the listed ones, `manifest.json`, `signature` and `LICENSE`.
- **Skills**: a skill file uses the same format as the app's own skill files (a small header with `postapad-skill`, `id`, `name`, `input`, `output`, then the instructions as the body). It is plain text: the host reads it as data and never runs anything from it. The title shown is the one in the manifest. A plugin skill is a single step that never searches the web: chain keys (`then`, `role`, `retry`), `web` and `input: previous` are not honored (a copy in the user's skills can turn web search on), and a file that is not valid or is too large is left out. Skills appear in the AI skills window marked with the plugin's name and are read-only; they run like the built-in ones. "Copy to my skills" saves an editable copy under a new id (it never overwrites one of the user's skills). A plugin that is disabled or removed takes its skills out of the list; copies stay.
- **Reserved ids**: `cat`, `kanban`, `gantt`, `stickies`, `ots-anchor`, `postapad`, `core`, `app`, `host`, `plugin`, `plugins`, `system`. A package with a reserved id installs only when signed with the Postapad plugin key. An update of an installed plugin must carry the same signing key as the installed copy (unsigned replaces unsigned only after the user confirms).

Validation is `validateManifest(object)` / `parseManifest(bytes)`; the bundle check is `checkBundleFiles` and `verifyBundle` (hashes every file with SHA-256). The host loads nothing unless all of them pass.

## 4. Permissions

Asked once at install; asked again on update only when the list grows.

| Permission | Grants | Prompt |
| --- | --- | --- |
| `notes.read` | Snapshot of note summaries, items and links; change stream of the same | yes |
| `notes.read.text` | Full text of one note on request (`notes.getText`) | yes, sensitive |
| `items.write` | Guarded item operations (`items.apply`) | yes |
| `notes.create` | Create notes through the app's import plan: in a new group (1.0 form), or (1.1) in an existing group, the vault root, or a new group the user confirms | yes |
| `notes.append` (1.1) | Add text at the end of existing notes; never changes existing text | yes |
| `storage` | The plugin's own data store (section 10) | no (implicit, listed) |
| `editor.activity` | Typing on/off and the id of the current note; never text | yes |
| `ai` | Submit a job to the user's configured AI provider; the result appears in the AI panel as a suggestion the user accepts or rejects; the plugin learns only the outcome and never sees keys | yes |
| `ledger.head` | Read the tamper-evident history head and record an anchor for it | yes |
| `net` | Brokered requests to the origins listed in `net` only | yes, sensitive; on the desktop app it works as soon as it is granted, in a browser tab after the next reload |

- **Network origins** are `https://host[:port]` in lower case, with no path, query, fragment, user info or wildcard. Plain `http` is allowed only for `localhost` and `127.0.0.1`. A plugin frame never has network access of its own. Its requests go through the app, which checks the origin against the manifest and the user's grant, and then through a hidden, script-less net page (`/plugin-net.html`) on the app's own origin. That page's Content Security Policy lists exactly the granted origins, and the app page's own connection policy does not include them, so the browser enforces the grant as well. In a browser tab the list is fixed when the page starts: it can only narrow while the page runs (disable, uninstall, revoke). A plugin installed, enabled or approved later, in this tab or another, gets its origins after a reload, and Settings > Plugins says "Reload to apply"; a plugin that needs an origin the user chooses (`netUser`) is not available there (5.7). On the desktop app a new grant works at once, with no restart: a fresh net frame for the wider list is ready before the request is answered. A removed grant closes that origin's sockets and sends no new request to it. Requests carry no cookies or credentials, cannot set `Cookie`, `Host`, `Origin`, `Referer`, `Proxy-*` or `Sec-*` headers, have a timeout and a response size cap, and do not follow redirects to other origins. On the desktop app, main checks the same requests a third time (DESKTOP.md section 17).
- **Grants** are stored per device in the app's own storage, never in the vault, and can be revoked in Settings > Plugins. Permissions in force = requested by the current manifest ∩ (implicit ∪ granted); a grant never revives a permission the manifest dropped.
- A request without the needed permission is answered with error `permission`.

## 5. RPC

### 5.1 Transport and envelopes

The host creates a `MessageChannel` per frame and hands one port to the frame once, at boot. Messages are structured-clone data (no functions, no DOM objects); binary data is `Uint8Array`. The host never listens to `window` messages from plugin frames.

| Envelope | Shape |
| --- | --- |
| request | `{ id, method, params }` |
| success | `{ id, result }` |
| failure | `{ id, error: { code, message? } }` |
| event | `{ event, data }` (no answer) |

- Both sides send requests. `id` is a positive integer (at most 2³¹−1) chosen by the sender, unique among its open requests; answers match the sender's own ids.
- `method` and `event` names are dot-separated lower-camel segments (`notes.getText`), at most 64 characters.
- An envelope with other keys, a bad id or a bad name is invalid. An invalid request with a readable id is answered `invalid`; other invalid messages are dropped.
- **Size cap**: 4 MiB per message (estimated structured-clone size). Larger messages are refused with `too-large`; the snapshot is paged for that reason.
- **Rate limits**: each method and plugin event has a token bucket (burst, refill per second; values in `PLUGIN_METHODS` / `PLUGIN_EVENTS`). Over the limit → `rate-limited`.

### 5.2 Error codes

| Code | Meaning |
| --- | --- |
| `unsupported` | Method or event unknown to this host. Plugins use it for feature detection (a 1.0 host answers it for every 1.1 method). |
| `permission` | The plugin lacks the permission (message names it). |
| `invalid` | Envelope or params failed validation, or `plugin.hello` was not called first. |
| `too-large` | Message over 4 MiB, or a response too large to send. |
| `rate-limited` | Too many requests of this method. |
| `not-found` | Note, cursor or contribution does not exist (any more). |
| `quota` | Plugin storage quota exceeded. |
| `unavailable` | Not possible now (feature off, no network, the net frame could not start, ledger off). |
| `declined` (1.1) | The user declined a dialog the app showed for the call (a new group for `notes.create`). |
| `failed` | Anything else; the message is for logs only. |
| `closed` | The port closed before an answer. |

The host checks in this order: method known in its API version (`unsupported`), permission (`permission`), params (`invalid`), rate limit (`rate-limited`).

### 5.3 Handshake

The first request of every plugin is `plugin.hello { api }` with the API version the plugin was built against. The host answers `unsupported` when that version or the manifest's `api` is incompatible (section 8), `invalid` for any other request before the handshake, and otherwise:

```ts
{ api, pluginId, version, locale, permissions, net, surface, theme }
```

`surface` says what this frame shows: `{ kind: "view", id, placement }`, `{ kind: "slot", id, slot }`, or `{ kind: "background" }` for a hidden frame (commands, importers, exporters). `theme` is `{ scheme: "light" | "dark", tokens: { "--name": "value" } }`.

### 5.4 Plugin → host requests

| Method | Permission | Params → result |
| --- | --- | --- |
| `plugin.hello` | — | `{ api }` → hello result (5.3) |
| `notes.snapshot` | `notes.read` | `{ cursor?, limit? (1–5000) }` → `{ rev, notes, items, links, cursor }` |
| `notes.subscribe` / `notes.unsubscribe` | `notes.read` | `{}` → `{ rev }` / `{}`; deltas arrive as `notes.changed` |
| `notes.getText` | `notes.read.text` | `{ id }` → `{ id, rev, text }` |
| `notes.create` | `notes.create` | `{ notes: [{ name, text }], key? }` (1–1000) → `{ group, ids }`; 1.1 adds the target form (5.7) |
| `notes.append` (1.1) | `notes.append` | `{ noteId, text, key? }` → `{ status, rev?, repeated?, reason? }` (5.7) |
| `items.apply` | `items.write` | `{ noteId, noteRev, ops }` → `{ status, rev? , reason? }` (section 6) |
| `storage.get` | `storage` | `{ key, scope? }` → `{ value }` (null when absent) |
| `storage.set` | `storage` | `{ key, value, scope? }` (JSON data) → `{}` |
| `storage.delete` | `storage` | `{ key, scope? }` → `{}` |
| `storage.list` | `storage` | `{ prefix?, scope? }` → `{ keys }` (sorted) |
| `editor.subscribe` / `editor.unsubscribe` | `editor.activity` | `{}` → `{ typing, noteId }` / `{}` |
| `ai.submit` | `ai` | `{ skill \| prompt, noteIds (≤ 50) }` → `{ outcome: "accepted" \| "rejected" \| "cancelled" }` |
| `ledger.head` | `ledger.head` | `{}` → `{ head: { seq, hash } \| null }` (null: history ledger off) |
| `ledger.anchor` | `ledger.head` | `{ seq, hash, kind, proof (≤ 64 KiB) }` → `{ recorded: true }` |
| `net.fetch` | `net` | `{ url, method?, headers?, body? }` → `{ status, headers, body: Uint8Array }` |
| `net.requestOrigin` (1.1) | `net` | `{ slot, origin }` → `{ origin }` (5.7) |
| `net.userOrigin` (1.1) | `net` | `{ slot }` → `{ origin }` (null when none) |
| `net.socket.open` (1.1) | `net` | `{ url, protocols? }` → `{ socket }` (5.7) |
| `net.socket.send` (1.1) | `net` | `{ socket, data }` (string or `Uint8Array`, at most 64 KiB) → `{}` |
| `net.socket.close` (1.1) | `net` | `{ socket, code?, reason? }` → `{}` |
| `settings.open` (1.2) | — | `{}` → `{}`; opens Settings at the plugin's own page (5.8) |
| `ui.openNote` | — | `{ id, fp? }` → `{}`; opens the note in the app (at the item, when given) |

Storage keys are 1–256 characters without control characters. Note ids are the notes' ULIDs.

### 5.5 Host → plugin requests

| Method | Params → result |
| --- | --- |
| `ping` | `{}` → `{}` (liveness; answered by the SDK) |
| `command.run` | `{ id }` (local command id) → `{}` |
| `import.run` | `{ importerId, files: [{ name, bytes }] }` → `{ notes: [{ name, text }] }`; the host creates the notes in a new group through its import plan |
| `export.run` | `{ exporterId, notes: [{ id, title, text }] }` → `{ files: [{ name, bytes }] }`; the host saves the files where the user chooses |

The host validates every result: plugin output is untrusted (file and note names without `/` or `\`, sizes, types). An exporter needs the `notes.read.text` permission and receives the text of exactly the notes the user chose for that export (the app asks which notes before it sends anything), and nothing else. One call carries about 4 MB of text at most: a larger choice is refused with a message asking for fewer notes.

### 5.6 Events

| Direction | Event | Data |
| --- | --- | --- |
| host → plugin | `theme` | `{ scheme, tokens }` |
| host → plugin | `locale` | `{ locale }` |
| host → plugin | `notes.changed` | `{ rev, fromRev, notes, items, links, removed }`: each changed note with all its items and outgoing links |
| host → plugin | `editor.activity` | `{ typing }` |
| host → plugin | `editor.note` | `{ noteId }` |
| host → plugin | `visibility` | `{ visible }` |
| host → plugin | `net.socket.opened` (1.1) | `{ socket, protocol }` |
| host → plugin | `net.socket.message` (1.1) | `{ socket, data }` (string or `Uint8Array`) |
| host → plugin | `net.socket.closed` (1.1) | `{ socket, code, reason, clean }` |
| plugin → host | `keys.forward` | `{ key, code, ctrlKey, altKey, shiftKey, metaKey }` |
| plugin → host | `plugin.error` | `{ message }` (counted by the liveness watchdog, logged) |

`keys.forward` carries only shortcuts the plugin did not handle: a key with Ctrl, Alt or Meta, or Escape, or F1–F12. The host runs it through its command registry, so global shortcuts keep working while a plugin has focus. Plain typing is never forwarded. Unknown or invalid plugin events are dropped.

### 5.7 API 1.1

API `1.1` only adds; nothing in 1.0 changes meaning. A plugin that needs these declares `"api": "1.1"` (a manifest that asks for `notes.append` must). On a 1.0 host the new methods answer `unsupported`. The wire contract with test vectors is in [INBOX.md](INBOX.md) (section 13); this is the summary.

- **`notes.append { noteId, text, key? }`** (permission `notes.append`; burst 10, 2 per second). `text` is 1–262,144 characters without NUL. The host reads the note through its guarded save path and writes `old + separator + block` as **one change and one undo step** (in the open editor when the note is open there). The separator is a line break if the note does not end with one, then an empty line unless the body is empty or already ends with one; the block is `text` with its line breaks converted to the note's line ending (the first one in the file, LF if none) and a final line break. No byte of the existing note changes (apart from the `updated` key every save maintains), and the empty line keeps a `---` first line of the block from turning the last paragraph into a heading. No `noteRev`: appends do not depend on the note's content, and the host retries its own save on a revision conflict. `status` is `ok` (with `rev`), `read-only` or `failed`; a missing note is error `not-found`. `appendToText` in the package is the exact rule.
- **`notes.create` with a target** — call-level `group`, `createGroup?`, `key?`. With `group` present the entries are `{ title, body }` (`title`: 1–200 characters or `null` to derive it from the body). `group` is `null` (the vault root) or a group path. The body is written exactly as given after a frontmatter the host writes (LF; `id`, `created`, and `title` when given); it is **never read as frontmatter**, so a body that starts with `---` stays body text. A group that does not exist answers `not-found`, unless `createGroup: true`: then the app asks the user in its own dialog (naming the plugin and the group path), and a refusal answers `declined`. An existing group never asks. Result `{ group, ids }`. Without `group` the 1.0 behaviour (a new group per call) stays.
- **Idempotency `key`** on `notes.append` and `notes.create` (on `notes.create` only together with `group`: the old form picks its ids itself and cannot be checked after a crash, so a `key` without `group` answers `invalid`): 1–128 characters of `A-Z a-z 0-9 : . _ -`. The host remembers the result of the last 1000 keyed calls per plugin on this device for 30 days. A call with a remembered key returns the first result with `repeated: true` and writes nothing, also after a crash at any point: the host records the key as pending (with the note ids it will use) before writing, and on a repeat checks whether the write happened before doing it again. A refusal (`read-only`, `failed`, `declined`, `not-found`) does not use the key up, and a create that only partly succeeded stays pending, so the repeat writes the notes still missing. Calls with one key never run at the same time, also across tabs and windows.
- **Device scope**: `storage.get/set/delete/list` accept `scope: "vault" | "device"` (default `vault`). The device store lives in the app's own storage on this device, sealed at rest like remembered AI keys, and is never part of the vault, sync, exports or debug information. Quota 256 KiB per plugin; "Remove plugin data" removes it. Keep keys and tokens there.
- **User-chosen origins** (`netUser`): a plugin whose server differs per user declares named slots, and the install dialog lists them as "connects to a server you choose". `net.requestOrigin { slot, origin }` asks for one origin per slot. The app refuses (`invalid`) an undeclared slot and any origin with a path, query, fragment, user info or wildcard, or `http://` / `ws://` on a host other than `localhost` / `127.0.0.1` (`wss://` means `https://`; `ws://` on loopback means `http://`). Scheme and host are case-insensitive and are stored in lower case (`HTTPS://Example.com` becomes `https://example.com`). It then asks the user in its own dialog (an in-app dialog on the web, an OS dialog on the desktop app) with the plugin's name, the slot's label and the exact origin, so a plugin cannot confirm for itself; a refusal answers `declined`, and the app then answers `declined` for the same plugin and slot without a dialog until the user acts (changes or removes the origin in Settings > Plugins, or turns the plugin off and on again) or the app restarts; restarting the plugin alone does not clear it. On accept the origin is stored per device for that plugin and slot and counts as a granted `net` origin for `net.fetch` and `net.socket`. **Web: not available.** A browser tab never widens plugin network access while the page runs, so a plugin with `netUser` slots shows as "not available in the browser" (with the reason, en and ko) in Settings > Plugins, and cannot be turned on there (`enable` answers `unavailable`; a stored one stays off). Should a call reach `net.requestOrigin` anyway, the origin is stored, the dialog says "Reload to apply", the call answers `unavailable`, and the origin counts only after a reload, whether the change came from this tab or another. **Desktop:** a granted origin works at once, with no restart: the net frame for the new list is ready before the call is answered, and the user's yes in the shell's own OS dialog comes first. Shells older than API 11 keep the old behaviour, where calls answer `unavailable` until the app restarts. Asking for the origin that is already stored asks nothing; a different one asks again and replaces the old one. `net.userOrigin { slot }` returns the stored origin or `null`. Settings > Plugins lists each chosen origin with a Remove button. Removing it, replacing it, or uninstalling the plugin revokes it at once and closes the plugin's open sockets to it, unless another slot of the plugin (or its manifest's `net`) still holds the same origin.
- **`net.socket`**: a WebSocket that the app opens and relays, under the `net` permission and its origins. `url` is `wss://` on a granted `https` origin, or `ws://` only for `localhost` / `127.0.0.1` granted as `http`; a path and query are allowed, user info and fragments are not. The origin is checked against the manifest and the grant; the socket opens in the plugin's net frame, whose own policy lists the granted origins with `wss:` (and `ws:` for localhost), so the browser checks the origin as well as the app, as for `net.fetch`. No custom headers or cookies; tokens go in a message, never in the URL. Caps: 4 open sockets per plugin; incoming messages at most 1 MiB (larger closes the socket with 1009); at most 256 undelivered incoming messages per socket (more closes it with 1008); `open` burst 3 then 1 per 5 s, `send` burst 20 then 10 per second, `close` burst 10 then 5 per second. A socket belongs to the frame that opened it and is closed when that frame goes away, when the plugin is disabled or uninstalled, or when its origin is removed or replaced; the app never reconnects on its own. Errors: `permission`, `invalid` (bad URL or origin not granted), `unavailable` (no network, or the net frame could not start), `rate-limited` (also a fifth open socket), `not-found` (unknown socket), `too-large`.

### 5.8 API 1.2

API `1.2` only adds; a 1.0 or 1.1 manifest and plugin behave exactly as before. A manifest that uses the new fields must declare `"api": "1.2"` (the validator refuses `contributes.settings` and `views[].toolbar` below that). On an older host the new method answers `unsupported`.

- **Settings page**: `contributes.settings: { title? }`. In Settings > Plugins, every turned-on plugin that has it gets a "Settings" button in its row. Pressing it replaces the list with the plugin's settings page and a Back button. The page is a frame like a view's, with the same sandbox, CSP and permissions, and its handshake reports the surface `{ kind: "settings" }` (the plugin draws its own form there; its values go in its own `storage`, `net.userOrigin` and so on). The heading is `title`, or "Plugin settings" without one. A plugin that is not running has no button.
- **`settings.open`** (no permission; no params; burst 3, 1 per second) → `{}`. The plugin asks the app to open the Settings dialog on Plugins at its own settings page, for example from a view that is not set up yet ("Open settings"). It only works as the answer to something the user did in the plugin's own frame: the app answers `declined` for a background frame and for any frame that does not have focus (a click or key inside the frame gives it focus), so a plugin cannot pop the dialog up on its own. When Settings already shows that plugin's page the call does nothing and answers `{}`. Answers `unavailable` when the plugin declares no `contributes.settings`. Closing the dialog also closes the plugin's settings frame; the next visit to Settings starts on the list. If the plugin is turned off or stops while its page is shown, the page closes or shows the "This plugin stopped" notice with Restart.
- **Top-bar button**: `views[].toolbar: true`. The app shows an icon button for that view in the top bar, next to the sticky-notes button. A click opens the view in its first `placement` (`side` or `pane`) and closes it when it is open; the button has `aria-pressed` while the view is open, and the view's title as name and tooltip. The icon is the app's generic plugin glyph unless the view sets `icon` (needs `toolbar: true`): either the name of a built-in icon (`plugin`, `board`, `calendar`, `folder`, `label`, `pin`, `pencil`, `search`, `clock`, `list`, `overview`, `link`, `code`, `palette`, `paperclip`, `archive`, `check`, `download`, `settings`, `bullet`, `task`, `quote`) or `{ "path": "M4 4h16v16H4z" }`, SVG path data drawn as strokes on a 24 x 24 grid (at most 400 characters, only the path commands `M L H V C S Q T A Z` with numbers, `.`, `,`, `-`, `+`, `e` and spaces, starting with `M`). No URLs, markup or images; anything else makes the manifest invalid. The user can hide the button per view in Settings > Plugins ("Show … in the top bar", default on, kept on this device); the view stays reachable from the Views menu either way. Only views of running plugins get a button.
- **Always-on background frame**: `contributes.background: true` (needs `net`; the validator refuses it below 1.2 or without `net`). The app opens the plugin's hidden `background` frame (the one commands, importers and exporters use) as soon as the plugin is running and may reach at least one network origin, either one the user granted or one the user chose for a `netUser` slot, and keeps it open instead of starting it on first use. It is the same frame as before, with the same sandbox, CSP and permissions; the plugin decides what it does there (for example, poll a service while no view is open). The frame is closed when the plugin is turned off, uninstalled or unloaded, and when its last network origin is removed; it is started again when an origin comes back. A plugin that stopped (crashed or did not start in time) is not started again on its own: the user's Restart does it. No frame is created in safe mode or for a plugin that is waiting for consent. The frame is not shown and has no keys, but it counts as a frame of the plugin for socket limits and for the one-poller rule a plugin keeps among its own frames.
- **Empty groups in the snapshot**: `notes.snapshot` pages and `notes.changed` deltas carry `emptyGroups`, the paths of groups that exist but hold no readable note in them or below (sorted). A group with notes is already known from `notes[].group`, so with this list a plugin sees the whole group tree. A page carries the same list on every page; a delta carries the whole current list, and a change in it alone is sent as a delta. Creating or deleting an empty group changes the snapshot `rev`, but the app tells a subscriber about it at the next change it notices, so a plugin that needs it sooner reads the snapshot again. The fake host takes the list in `emptyGroups`.
- `PLUGIN_API` is `"1.2"`; the fake host (`@postapad/plugin-api/testing`) answers `settings.open` and counts the calls in `settingsOpened`.

## 6. Data access

### 6.1 Read

- `notes.snapshot` returns the whole readable vault in pages. The first call (no `cursor`) pins the snapshot at one vault revision `rev`; later pages, requested with the returned `cursor`, belong to the same revision. The last page has `cursor: null`. A cursor that expired answers `not-found`; start again.
- **Note summary**: `id, title, group, topics, labels, start, due, color, shape, pinned, archived, keys, rev`; `keys` holds the frontmatter keys the note format does not know that have a scalar value (string, boolean, number), at most 64 keys and 1024 characters per string, so a plugin can read a custom key such as `status` that `setNoteKeys` wrote.
- **Item**: a checkbox line, a line with labels, or a line with date marks: `fp, noteId, line, kind, text, checked?, labels [{ name, resolved }], start, due`.
- **Link**: `{ from, to }` note ids.
- `notes.subscribe` streams `notes.changed` deltas stamped with `rev` / `fromRev`; a plugin that misses a step re-reads the snapshot.
- **Fingerprints** (`fp`) identify one item line by its note, position and text. They are opaque strings (at most 128 characters): compare them for equality, never parse them. Any change to the line gives it a new fingerprint. Plugins store layout data (board order, collapsed columns) by fingerprint, never by line number alone; unknown fingerprints fall to the end.

### 6.2 Write

`items.apply { noteId, noteRev, ops }` applies 1–100 operations to one note as **one change and one undo step**, all or nothing:

| Op | Effect |
| --- | --- |
| `{ op: "toggle", fp }` | Toggle a checkbox |
| `{ op: "resolve", fp, label }` | Resolve a label (strikethrough, never removal) |
| `{ op: "unresolve", fp, label }` | Undo a resolve |
| `{ op: "replaceLabel", fp, from, to }` | Rename one label on one line |
| `{ op: "setDates", target, start?, due? }` | `target` is an `fp` or `"note"` (frontmatter); a missing date is kept, `null` clears it |
| `{ op: "setNoteKeys", keys }` | Set (or with `null` remove) 1–20 frontmatter keys |
| `{ op: "appendItem", text }` | Append one line (1–2000 characters, no line break) at the end of the note |

- Dates are `YYYY-MM-DD` or an RFC 3339 date-time with seconds and an offset, naming a real calendar date ([FORMAT.md](FORMAT.md)).
- Labels are label names without brackets (no `[`, `]`, line breaks, or spaces at either end).
- `setNoteKeys` may set `topics` (list of strings), `color`, `shape` (lower-case names), `pinned`, `archived` (booleans), `start`, `due` (dates), and any key unknown to the note format as a scalar (string, number, boolean). It may never set `id`, `created`, `updated`, `title`, `labels`, `code`, `source`, `ai-chat` or `postapad`.
- Only the touched line or frontmatter key changes; every other byte of the note stays as it was.

Result `status`:

| Status | Meaning; what the plugin does |
| --- | --- |
| `ok` | Applied; `rev` is the note's new revision |
| `stale` | A fingerprint no longer matches (the line changed); refresh and show the current state |
| `conflict` | `noteRev` is not the note's current revision and the retry did not resolve it; refresh |
| `read-only` | The note cannot be written (read-only vault or window); tell the user |
| `failed` | Anything else (`reason` for logs) |

The app performs the write through its normal guarded save path: flush pending edits, read the note with its revision, apply the ops, save with the expected revision, retry once on a conflict.

## 7. Sandbox

- **Frame**: `<iframe sandbox="allow-scripts">` without `allow-same-origin`, `allow-popups`, `allow-forms`, `allow-modals` or top navigation. The frame's origin is opaque, so the app's IndexedDB, localStorage, Cache Storage, cookies, BroadcastChannels and DOM are unreachable.
- **Host document**: a fixed `srcdoc` document built into the app (no file is fetched, so it loads offline with nothing but the app's own cache). A `srcdoc` document keeps the app's Content Security Policy and adds its own; both apply. Its own policy is `default-src 'none'; script-src 'sha256-<boot script>' blob:; img-src data: blob:; worker-src blob:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'; require-trusted-types-for 'script'`. The app's policy admits the same boot script hash and `blob:` scripts and workers for it, and takes them out again in safe mode. The app's policy also has `'wasm-unsafe-eval'` (for its own QR scanner and device crypto), but the frame's own `script-src` does not, so a plugin cannot compile WebAssembly, in its frame or in its workers.
- **Hardening in the frame**: before any plugin code runs, the boot script deletes `RTCPeerConnection`, `webkitRTCPeerConnection`, `RTCDataChannel`, the related WebRTC classes and `XSLTProcessor`, and refuses the ways it knows to make an `iframe`, `frame`, `object` or `embed` element (a `NotAllowedError`):
  - `createElement`, `createElementNS` and `document.implementation.createDocument` refuse those names.
  - `customElements.define` refuses a customized built-in that extends one of them (`{ extends: "iframe" }`), so `new` of a class that extends `HTMLIFrameElement` and the like throws.
  - The `createHTML` of every Trusted Types policy, `execCommand("insertHTML")`, and `setHTMLUnsafe`, `setHTML`, `Document.parseHTMLUnsafe` and `Document.parseHTML` when given a string, refuse markup with such a tag, an XML entity declaration or a declarative shadow root (`shadowrootmode`). Every other HTML parser input (`innerHTML`, `insertAdjacentHTML`, `DOMParser`, `document.write`, ...) must be `TrustedHTML`, so it comes from a checked `createHTML`.
  - `contentWindow` and `contentDocument` of frame elements return null.
  - `attachShadow` makes every shadow root non-clonable (`clonable: false`), so every shadow root in the frame comes from `attachShadow`.
  - A frame that appears anyway, in the document or in a shadow root, has the WebRTC globals of its window deleted and is removed.

  `frame-src 'none'` alone would not stop a child frame: it governs frame URLs, not an `about:blank` or `srcdoc` child. Apart from these checks, the browser gives any child of the plugin frame its own opaque origin (the sandbox flags are inherited), so a plugin cannot read the child's globals, and a `srcdoc` child cannot load the plugin's `blob:` scripts; the one inline script the policy admits there is the boot script, which removes WebRTC again. The browser tests check both: that each of these routes is refused, and what a child frame made past the checks gives a plugin. A plugin has no use for a frame. This is best effort (section 13): plugin code runs in the same JavaScript realm as these checks, and a route nobody knows yet is not covered.
- **Loading**: the app reads the bundle from its own plugin code store and verifies every hash. On the frame's first load it posts one message to the frame with the plugin's `MessagePort` and the bytes of `main`; the boot script accepts only that message from the parent window, turns the bytes into a `blob:` URL, imports it as a module and calls its exported `activate(port)`. A failed import is reported as a `plugin.error` event. A later load of the same frame means the plugin replaced its own document (navigated or reloaded it): the app removes the frame and marks the plugin stopped; it never hands out a port twice. No `eval`.
- **Bundle**: `main` is a single ES module file (no code splitting): relative imports cannot be resolved from a `blob:` URL. Assets are read as bytes and used through `blob:` or `data:` URLs.
- **Styles and fonts**: no style sheets or fonts by URL. Use CSSOM (`element.style`), constructable style sheets (`document.adoptedStyleSheets`) and `new FontFace(name, bytes)`. The `style` attribute and `<style>` elements are refused.
- **Trusted Types**: enforced in Chromium and WebKit. Build DOM with `createElement` and text nodes; a plugin that needs a sink creates its own policy (for example `createScriptURL` for a worker). The frame's policy has no `trusted-types` directive, so any policy name works, but a policy's `createHTML` that returns markup for a frame or a declarative shadow root (see Hardening in the frame) throws a `NotAllowedError`.
- **Workers**: classic `blob:` workers only (`new Worker(policy.createScriptURL(blobUrl))`); module workers are refused in an opaque origin by Chromium.
- **Rendering**: the app never inserts plugin output into its own pages as HTML; a plugin draws only inside its frame. The SDK offers a DOM builder; first-party plugins are lint-checked against `innerHTML` and friends.
- **Frames**: a frame per visible surface (an open view, a filled slot), created when the view opens and removed when it closes; a plugin with only commands, importers or exporters gets one hidden `background` frame, started on first use, or kept open from the start when the manifest says `contributes.background` (5.8). Frames of the same plugin share nothing but the plugin's storage.
- **Navigation**: a plugin frame cannot load an app page: with video embeds off the app refuses every frame URL, and with embeds on it refuses its own pages and allows only the two embed player origins. Such a navigation still ends the plugin (see Loading).
- **Keys**: the SDK forwards a keydown as `keys.forward` only when it is a shortcut (section 5.6), never a bare modifier key and never a keydown of an open IME composition (`isComposing` or key code 229); `keyToForward` in the package applies this rule. The app replays it through its own shortcut handling, but only while that plugin's frame is the focused element of a focused window: a key from a hidden background frame, or from a frame the user is not typing in, is dropped. Commands that write note text, create or remove notes, or accept a suggestion (Accept AI suggestion, undo and redo, label insertion, new note, delete, archive, link insertion and the like) are marked `noForward` in the app's command registry and never run from a forwarded key.
- **Liveness**: the host pings each frame; a frame that stops answering or reports too many errors is removed and the plugin marked stopped, with "Restart" and "Disable". This never decides the order or correctness of any data operation.
- **Desktop**: the same web build and the same sandbox. Plugin frames never get the desktop bridge (the preload is attached to the main frame only), the host document inherits the desktop response header policy, and any navigation of a plugin frame away from its `srcdoc` document is blocked. Granted network origins pass a third check there: the desktop shell lets plugin traffic reach only the origins it has been told about, and a grant made while the app runs needs a yes in an OS dialog. `--safe-mode` on the command line starts the desktop app in safe mode (details in [DESKTOP.md](DESKTOP.md) section 17).

## 8. Versioning

- The host speaks `PLUGIN_API = "1.2"`. A manifest `api: "1.2"` means: needs major 1 and minor 2 or later. A host with another major disables the plugin with a notice ("Needs a newer Postapad" / "Needs a plugin update") and keeps its data.
- Minor versions only add methods, events, fields and permissions. A method a host does not know answers `unsupported`, so a plugin can detect features and degrade.
- `manifestVersion` changes only when the manifest format itself changes incompatibly.
- `@postapad/plugin-api` follows the API: its exported `PLUGIN_API` is the API it describes. The `plugins` repository pins a released version of it.
- On a plugin update, data is kept. If `permissions` or `net` grew, the plugin stays disabled until the user approves the new permissions.

## 9. Safe mode

Safe mode starts the app with **no sandboxed plugins at all** (first-party included) and no plugin frames allowed (`frame-src 'none'` for plugins). Plugin code, grants and data are untouched.

| Trigger | Where |
| --- | --- |
| `?safe-mode` in the URL | Web and desktop |
| Help > Restart in safe mode | Web and desktop |
| `--safe-mode` command-line flag | Desktop |
| Offer at startup after 2 unfinished boots | Web and desktop |

- **Boot counter**: right before plugins start loading, the app increments `postapad:plugins:boot` in localStorage; when the app reaches its normal "booted" state it clears the counter. A start that finds the counter at 2 or more offers safe mode. The counter is state, not a timer: a slow start that finishes still clears it.
- A banner says safe mode is on, with "Restart normally".

## 10. Storage

- **Code**: installed bundles are kept in the app's own storage on each device, not in the vault: a synced vault never carries executable code to another device.
- **Data**: `storage.*` keeps JSON values per plugin, with a default quota of 5 MiB (`quota` error beyond it). With `scope: "device"` (1.1) the data is kept sealed on this device only, never with the vault, with a quota of 256 KiB (section 5.7). In a folder vault the data file lives under `.postapad/plugins/<id>/` and syncs with the vault, so board layouts follow the user; in the browser it lives in the app's own storage. Plugin data never goes into notes.
- **Uninstall** removes the code; data stays until the user chooses "Remove plugin data". The app remembers whose data it is (the signer of the uninstalled plugin). A plugin of another publisher, or an unsigned one against signed data, that takes the same id later is not given that data: installing it asks the user to delete the old data first, and only then installs. Nothing is deleted without that explicit choice, and notes are never touched.
- **Older versions**: a package older than the installed copy of the same plugin installs only after the user confirms the dialog's "install the older version" box.

## 11. Packages and installation

- **Package**: `<id>-<version>.postapad-plugin`, a zip of `manifest.json`, the files in `files`, optional `LICENSE` and optional `signature` (ed25519 over the exact bytes of `manifest.json`; since the manifest hashes every file, it covers the whole bundle). The `signature` file is JSON: `{"v":1,"alg":"ed25519","key":"<base64 raw public key>","sig":"<base64>"}`; the key id is the full SHA-256 of the raw key (64 hex characters); the app compares all of it, never a prefix. The app shows "Signed by Postapad" only for the project key ids it ships with; any other valid signature shows "Signed, publisher not verified" and pins that key for updates. A signature that does not verify refuses the install. Packages may use STORE or DEFLATE zip entries.
- **First-party plugins** are signed with a dedicated Postapad plugin key (not the app-update key) and built into the app from a pinned lock file: same origin, offline, no external requests. They show in Settings > Plugins and the Views menu and ask for permissions on first use.
- **Install from file** (web and desktop): pick or drop a `.postapad-plugin` file. The confirmation dialog shows name, publisher, signature state ("Signed by Postapad" or "Not verified"), permissions, network origins, contributions, size and SHA-256. For a plugin that is not verified it says that the plugin runs as trusted code, and for one that can read notes it adds that a browser cannot block every way out, so such a plugin could still send what it reads somewhere.
- **Install from URL**: desktop only, downloaded by the desktop shell over https with a size cap and no cookies, then the same confirmation. The web app shows the link for a manual download instead, because fetching an arbitrary host would break its network policy.
- **Plugin index**: the project website lists published plugins from the `plugins` repository's `index.json`, built when the site is built; the app does not fetch it.

### 11.1 Bundled plugins and the release steps

The signed first-party packages are checked in under `apps/web/plugins-bundled/` and pinned by SHA-256 in `apps/web/plugins.lock.json`. The build reads that folder (override with `POSTAPAD_PLUGINS_DIR`), checks every byte against the lock and fails on any mismatch, so a checkout needs no plugins repository. Builds that set `VITE_E2E` also trust a test key, so tests can install packages they sign themselves.

A production build trusts only the key ids in `apps/web/src/plugins/ui/trusted-keys.ts`: the Postapad plugin key, whose public half is `signing/plugin-signing.pub.pem` in the plugins repository. If that list were empty, the build would skip bundling with one warning and ship no bundled plugins.

The private key is the secret `POSTAPAD_PLUGIN_KEY` of the plugins repository's `plugin-signing` environment, which only `v*` tags can use. To ship new plugin versions:

1. In the plugins repository, raise the plugin's manifest version and the repository version in `package.json`, push to `main`, then push the tag `v<package.json version>`. The Release workflow builds, checks, signs, verifies and publishes the packages and `index.json` as a GitHub Release.
2. In this repository, download that release into an empty folder (`gh release download v<version> -R postapad/plugins -D <folder>`) and run `POSTAPAD_PLUGINS_SRC=<folder> npm run plugins:lock -w @postapad/web`. It rewrites `plugins.lock.json` and replaces the packages in `apps/web/plugins-bundled/`.
3. Commit the lock and the packages together. The next production build bundles them.

To rotate the key, add the new key id next to the old one for one release, then drop the old one.

Packages signed with the test key are never accepted by a production build.

## 12. Testing with the fake host

`@postapad/plugin-api/testing` exports `FakeHost` and `startFakePlugin`: an in-memory host that speaks the real protocol (structured cloning, asynchronous delivery) and applies the same envelope validation, permission checks, param checks and rate limits as the app. Vault semantics are simplified: items are records rather than Markdown lines, fingerprints change whenever an op touches an item, and revisions count up.

```ts
import { startFakePlugin } from "@postapad/plugin-api/testing";

const { host, client } = await startFakePlugin({
  manifest, // the plugin's manifest.json object
  notes: [{ id: "01J…", title: "Tasks", items: [{ kind: "checkbox", text: "buy milk" }] }],
});
const snap = await client.call("notes.snapshot", {});
await client.call("items.apply", {
  noteId: snap.notes[0].id,
  noteRev: snap.notes[0].rev,
  ops: [{ op: "toggle", fp: snap.items[0].fp }],
});
expect(host.note(snap.notes[0].id).items[0].checked).toBe(true);
```

1.1 adds `notes.append` on the fake notes, `notes.create` with a target group (a scripted answer for the group dialog: `groupDialog`), keyed-call memory, a device store, and a scriptable fake WebSocket server per granted origin (`sockets`; `inactiveNet` marks origins that the fake host reports as not yet active). Options cover granted permissions and origins, read-only mode, page size, a clock for rate limits, a fake `fetch`, AI outcomes, the ledger head and the storage quota. The host records `calls`, accepted and rejected plugin `events`, opened notes, created notes, anchors and AI jobs, and can drive the plugin (`runCommand`, `runImport`, `runExport`, `ping`, `emit`, `editNote`, `removeNote`, `setTyping`, `setCurrentNote`).

## 13. Security summary

- Plugin code runs only in an opaque-origin sandboxed frame with no network access of its own (requests go through the app) and no access to app storage or DOM.
- **Not a secrecy guarantee**: WebRTC (STUN and TURN servers) and the DNS lookups behind it are outside the page's Content Security Policy in current browsers, and a plugin could also use a way out that a browser adds later. The app removes WebRTC from the frame and refuses the ways it knows to make a child frame (which would be a fresh set of globals with WebRTC), but this is best effort: plugin code runs in the same JavaScript realm as those checks. A plugin that can read notes (`notes.read`, `notes.read.text`) can therefore leak what it reads. Treat a plugin that is "Not verified" like any program you install: trusted code, to be allowed only when you trust who made it. WebRTC inside a plugin's own workers is not closed by these steps. On the desktop app the main page's WebRTC (device sharing) is left as it is, because the browser setting that restricts WebRTC covers the whole page, not one frame.
- Every message is validated; permissions are checked per request; requests are size-capped and rate-limited.
- Note data is reachable only through the summary snapshot, an explicit full-text permission, and guarded writes that refuse stale data and change only the touched line or key.
- Network access is brokered to user-approved origins, runs only in a locked net frame whose policy lists those origins, and on the desktop is checked by main too.
- Imported files are never executed; a plugin bundle is code the user chose to install, verified by hash and optionally by signature.
- Safe mode always offers a way to start without any plugin.
