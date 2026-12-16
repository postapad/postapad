# Postapad desktop shell (security specification)

Status: version 1, draft until the first desktop release. This is the one canonical text for the desktop shell's security rules; user-facing install notes are in [desktop/README.md](desktop/README.md) and the storage protocol in [SIDECAR.md](SIDECAR.md).
Audience: implementers of `apps/electron` (main process, preload, routing, packaging) and of the web build's desktop bridge.

Pinned by tests: the IPC table of section 7 (`apps/electron/src/main/ipc.test.ts`: documented channels = registered channels, every handler refuses a foreign sender and malformed arguments), routing (`routing.test.ts`), the window, navigation, permission and network policies (`policy.test.ts`), the sidecar binary path and environment (`sidecar/binary.test.ts`, `sidecar/host.test.ts`) and the CSP allowlist (`apps/web/test/csp-allowlist.test.ts`).

The desktop app is a thin Electron shell around **the same web build** as the PWA. The renderer is untrusted by design: it renders user notes and imported files, so every power it gets goes through a narrow, typed preload API that main validates again. Main owns everything with authority: windows, file system paths, native dialogs, the storage sidecar ([SIDECAR.md](SIDECAR.md)), updates and logs.

Rules in one paragraph: context isolation, sandbox and no Node in every renderer; one privileged origin `app://postapad` served from files inside the app package; the web CSP sent as a header; no navigation away from the app and no new windows except the app's own; every permission and device chooser denied except clipboard write and fullscreen; a fixed set of IPC channels whose arguments main re-checks; file system paths never cross into the renderer; no network request unless the user turns a feature on.

Contents: 1 Startup · 2 Windows · 3 `app://` origin and routing · 4 CSP · 5 Navigation, windows, permissions, downloads · 6 Preload API · 7 IPC validation · 8 Main ↔ sidecar · 9 Vaults · 10 Single instance and file associations · 11 Window state · 12 Logs · 13 Network · 14 Packaging and fuses · 15 Updates · 16 Security test checklist

## 1. Startup (main, before and at `ready`)

Order matters; everything in this list runs before `app.whenReady()` unless marked.

1. **Identity** (permanent once released; changing any of them loses user data or breaks in-place upgrades): app id `dev.isaack.postapad` (electron-builder `appId`, Windows `setAppUserModelId`), product name `Postapad`, userData folder pinned with `app.setPath("userData", join(app.getPath("appData"), "Postapad"))`. Tests override userData only when `!app.isPackaged`.
2. **Single-instance lock** (section 10). If not acquired, quit immediately.
3. `app.enableSandbox()` (every renderer sandboxed, including any created by a library).
4. `protocol.registerSchemesAsPrivileged([{ scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, codeCache: true } }])`. Why each: `standard` gives a real origin (`app://postapad`) with relative URLs and per-origin storage; `secure` makes it a secure context (`crypto.subtle`, IndexedDB persistence rules as on https); `supportFetchAPI` lets the page `fetch` its own files; `stream` serves large files without buffering; `codeCache` keeps V8's code cache for the embedded scripts. Not granted: `allowServiceWorkers` (no service worker in the desktop app; the handler maps paths itself), `bypassCSP` (the header of section 4 always applies), `corsEnabled` (not needed for same-origin loads; add only with a test that needs it). Never `file://`: it has no stable origin and would need `GrantFileProtocolExtraPrivileges` (section 14).
5. Start the main log (section 12).
6. Global `web-contents-created` handler installing the guards of section 5 on every web contents.
7. At `ready`: `protocol.handle("app", handler)` (section 3); session handlers (permissions, downloads, network filter); then open the vault (section 9) and the main window.
8. Windows/Linux: no application menu (`Menu.setApplicationMenu(null)`), so Alt and F10 reach the web menubar. macOS keeps a minimal app menu with standard roles (later platforms).

## 2. Windows

Every `BrowserWindow` (main window, note windows, attachment viewer) is created by one function with these options; nothing else may create a window.

| `webPreferences` option | Value | Why |
| --- | --- | --- |
| `contextIsolation` | `true` | Page scripts cannot reach preload globals. |
| `sandbox` | `true` | Renderer is an OS-sandboxed Chromium process; preload gets only the sandboxed API set. |
| `nodeIntegration` | `false` | No Node in the page. |
| `nodeIntegrationInWorker` | `false` | No Node in workers. |
| `nodeIntegrationInSubFrames` | `false` | Preload runs in the top frame only; video embed frames never see it. |
| `webviewTag` | `false` | No `<webview>`. |
| `webSecurity` | `true` | Same-origin policy kept. |
| `allowRunningInsecureContent` | `false` | |
| `experimentalFeatures` | `false` | |
| `enableBlinkFeatures` | unset | |
| `safeDialogs` | `true` | A page cannot spam `alert`. |
| `navigateOnDragDrop` | `false` | Dropping a file never navigates; the web app handles drops. |
| `spellcheck` | `true` on Windows (system spell checker, no download); `false` elsewhere until dictionary downloads are proven off (section 13) | No network. |
| `devTools` | `!app.isPackaged` | |
| `preload` | absolute path of the bundled preload inside the app package | |
| `partition` / `session` | default session | One origin, one profile. |
| `additionalArguments` | none | |

Other window options: `show: false` until `ready-to-show`; `backgroundColor` from the theme boot colour to avoid a white flash; native frame kept on macOS and Linux; on Windows `titleBarStyle: "hidden"` with a `titleBarOverlay` (32 px, colours from the app bar, updated through `window.setTitleBarColor`) so the web menubar is the title bar; `title` set by the page; `autoHideMenuBar` irrelevant (no menu).

Window kinds are recognized by URL only, never by renderer claims:

| Kind | URL | Opened by |
| --- | --- | --- |
| main | `app://postapad/` | main at start |
| note | `app://postapad/?view=note&note=<ID>…` | the web app's `window.open` (section 5.2) |
| attachment viewer | `app://postapad/?view=attachment&note=<ID>&name=…` | the web app's `window.open` |

## 3. The `app://postapad` origin and routing

The origin `app://postapad` is permanent: IndexedDB, localStorage and other per-origin data of the desktop app live under it.

### 3.1 Files served

- The web build (`apps/web/dist`, the same bytes CI builds for the PWA) is copied at package time into the app archive under `web/`, together with `web/files.json`: a list of every served path with its SHA-256, written by the build step. This is the **embedded layer**.
- A newer, signed web build the user downloaded (section 15.2) is the **downloaded layer** in `userData/web-layer/`. The handler serves the newer of the two (a tie serves the embedded layer). `rust-licenses.txt` describes this shell's sidecar and is always read from the embedded layer.
- Not copied/served: `sw.js` (no service worker in the desktop app), `CNAME`, source maps, anything not in `files.json`.
- The handler serves only paths listed in the chosen layer's manifest (`files.json` for the embedded layer, the signed `release.json` for a downloaded one). A downloaded file is hashed again before every response and must match its listed SHA-256; a mismatch marks the layer failed and falls back. It never reads from the vault or any path derived from the request beyond the listed name.

### 3.2 Routing (pure module `apps/electron/src/main/routing.ts`, no Electron import, unit-tested)

`resolveRequest(method, url, fetchDest) → { status, file?, navigation }`:

1. Parse with `new URL`. Scheme must be `app:` and host exactly `postapad` (lowercase as normalized by the URL parser); anything else: 404. No port, username or password allowed: 400.
2. Method `GET` or `HEAD`; else 405.
3. Take the pathname without the leading `/`. Split on `/`. Decode each segment **once** with `decodeURIComponent` (a decode error: 400). Reject (400) when a decoded segment is `.` or `..`, contains `/`, `\`, `:`, NUL or another control character, or when an empty segment appears anywhere but at the end (`a//b`). Double-encoded input (`%252e%252e`) decodes to the literal text `%2e%2e`, which is simply not in `files.json` (404).
4. **Navigation** requests: the path is empty or ends with `/`, or `fetchDest` is `document`, or the last segment has no `.`. They get `index.html` (the single-page app routes on the query, e.g. `?view=note`). Only `index.html`, never another file, is a fallback.
5. Otherwise look the path up in `files.json`; missing: 404.
6. MIME type from a fixed table by extension: `html` `text/html; charset=utf-8`, `js`/`mjs` `text/javascript; charset=utf-8`, `css` `text/css; charset=utf-8`, `json` `application/json; charset=utf-8`, `webmanifest` `application/manifest+json; charset=utf-8`, `wasm` `application/wasm`, `png`, `jpg`, `gif`, `webp`, `svg` (`image/svg+xml`), `ico`, `woff2`, `woff`, `ttf`, `otf`, `txt` `text/plain; charset=utf-8`. Unknown extension: `application/octet-stream` (and it must not be in `files.json` in the first place; the build step fails on an unknown extension).

### 3.3 Response headers (every `app://` response, including errors)

| Header | Value |
| --- | --- |
| `Content-Security-Policy` | `cspHeader()` (section 4) |
| `Content-Type` | from the MIME table |
| `X-Content-Type-Options` | `nosniff` |
| `Cache-Control` | `no-cache` |
| `Referrer-Policy` | `no-referrer` |
| `Cross-Origin-Resource-Policy` | `same-origin` |

### 3.4 Routing tests (vitest, pure module)

200: `/`, `/?view=note&note=X`, `/index.html`, `/assets/<listed>.js` (MIME), `/icons/icon-192.png`.
404: `app://other/`, `app://POSTAPAD.evil/`, `https://postapad/`, `/sw.js`, `/CNAME`, `/missing.js`, `/%252e%252e/x`.
400: `/%2e%2e/x`, `/assets/%2e%2e/%2e%2e/x`, `/a%2fb`, `/a%5cb`, `/a\b`, `/C:%5cwindows`, `/a%00b`, `/a//b`, `/%`, `app://user:pw@postapad/`.
405: `POST /`.
Navigation: `/notes/anything` (no extension) → `index.html`; `fetchDest=document` for `/x.js` → `index.html`.
Every response carries the CSP header.

## 4. CSP

- Single source: `apps/web/csp.ts`. The Electron main bundle imports `cspHeader()` from it at build time (the bundler inlines it), so the header and the web build's `<meta>` can never drift. Nothing in `apps/electron` writes a CSP by hand.
- `cspHeader()` = the meta policy plus header-only directives (`frame-ancestors 'none'`), with the same `connect-src` as the meta policy: the page holds the sharing relay connection and the plugins' brokered requests run in the page's net frame (`/plugin-net.html`, section 17). The `index.html` `<meta>` policy also applies; the browser enforces both (the intersection). Today's header, directive by directive (the source and its reasons are in `apps/web/csp.ts`; `apps/web/test/csp-allowlist.test.ts` pins it):

  | Directive | Value | Why |
  | --- | --- | --- |
  | `default-src` | `'self'` | Nothing from elsewhere unless a directive below says so. |
  | `script-src` | `'self' 'sha256-<plugin boot>' blob:` | The bundled module scripts, plus what a sandboxed plugin frame runs: its `srcdoc` document inherits this policy, so the boot script (by hash, the only inline script) and the plugin bundle (a `blob:` module made inside the opaque frame) must pass it. No `eval`. Safe mode adds a second policy without them. |
  | `style-src` | `'self'` | Only the bundled CSS; no inline style. |
  | `img-src` | `'self' data: blob:` | Attachments and pasted images are shown from `blob:`/`data:` URLs; no remote images. |
  | `font-src` | `'self'` | Bundled fonts only. |
  | `connect-src` | `'self' https: http://localhost:* http://127.0.0.1:* wss: ws://localhost:* ws://127.0.0.1:*` | The page holds the sharing relay WebSocket itself (the end-to-end keys never leave the renderer; any `wss:` host, loopback `ws:` for a local development relay) and makes the brokered requests of plugins with the `net` permission. A second policy added at start (the connect lock) admits only the relays the user enabled and the origins granted to enabled plugins (none by default, no plugin origin in safe mode), and main's request filter admits only the relay sources, and those only from the app's own documents (never from an embed or plugin frame, section 13), and the origins the main window declared for its plugins at load (section 17). AI, GitHub and update requests run in main and are not admitted here. |
  | `worker-src` | `'self' blob:` | The app's own workers; classic `blob:` workers inside plugin frames. |
  | `frame-src` | `'self' https://www.youtube-nocookie.com https://player.vimeo.com` | Opt-in video embeds; a second `frame-src 'none'` policy locks them while embeds are off. |
  | `manifest-src` | `'self'` | |
  | `object-src` | `'none'` | No plugins. |
  | `base-uri` | `'self'` | A `<base>` cannot redirect relative URLs. |
  | `form-action` | `'self'` | No form can post elsewhere. |
  | `frame-ancestors` | `'none'` | Header only: no page may frame the app. |
- The opt-in video embeds keep their mechanics: `frame-src` lists the embed origins, and while embeds are off the web app adds a second `frame-src 'none'` policy at start. Turning embeds on takes effect after a reload, as on the web.
- The renderer's own network paths are the sharing relay WebSocket and the origins granted to plugins (see the table). With no relay enabled and no plugin granted a network origin, the connect lock leaves `connect-src 'self'` and main's request filter cancels every other outside request, so the renderer cannot reach the network; desktop features that need network (update check, AI, git backup) run in main. `script-src` follows the web policy exactly (the header is derived from it), so whatever it lists, such as `'wasm-unsafe-eval'` for the QR scanner and the device crypto, applies on the desktop too; the shell removes nothing from it.
- Electron e2e reuses the web fixture that fails a test on any CSP violation or console error.

## 5. Navigation, windows, permissions, downloads

Installed for every web contents in the global `web-contents-created` handler.

### 5.1 Navigation

- `will-navigate`, `will-redirect` (top frame): allow only the app page itself, `app://postapad/` (path `/`, any query or hash; section 3.2). Another app file (a licence text, a script) is refused too: it would get the desktop API without the app's start-up code, and a page that opened that window could drive it. The same rule holds for loads that emit no `will-navigate` (a reload or history step after `history.pushState` to another path): the request filter (section 13) cancels any top-frame `app:` request whose path is not `/`. Everything else `preventDefault()` and log `navigation-blocked` (scheme only, not the URL). A blocked navigation is **not** turned into `openExternal`: the web app opens links itself through the bridge, so any other navigation attempt is a bug or an attack.
- `will-frame-navigate` (subframes): allow `about:srcdoc` (the document of a plugin frame, section 17) and `https:` URLs on the embed origins of `apps/web/csp.ts` (`EMBED_FRAME_ORIGINS`) only. Every other frame navigation is refused, the app's own pages included: a plugin may navigate its own sandboxed frame, and an app page loaded there would run the app next to it. The page's CSP already blocks these (the plugin frame lock), this is a second layer; the request filter (section 13) also cancels any `app:` request for a subframe document.
- `will-attach-webview`: always `preventDefault()`.
- No `<a target>` or `form` submission can leave the origin: `form-action 'self'` in the CSP plus the handlers above.

### 5.2 New windows (`setWindowOpenHandler`)

| Requested URL | Action |
| --- | --- |
| `app://postapad/` with `view=note` or `view=attachment` | `{ action: "allow", overrideBrowserWindowOptions }` with the section 2 options (the same security settings, no relaxation) and the place and size the page asked for in the `window.open` features, kept on a screen and above the minimum size (section 11); the window is shown immediately. The opener relation is kept (the web app's detached windows talk to their opener). |
| `http:`, `https:`, `mailto:` | `shell.openExternal(url)` after the checks of `openExternal` (section 7), then `{ action: "deny" }` |
| anything else (`file:`, `javascript:`, `data:`, `blob:`, other `app://` URLs, custom schemes) | `{ action: "deny" }`, log `window-open-blocked` |

Requests from a subframe (an embed player) follow the same table, so a "Watch on YouTube" link opens the default browser.

### 5.3 Permissions

- `session.setPermissionRequestHandler` and `setPermissionCheckHandler`: allow `clipboard-sanitized-write` for `app://postapad`; allow `fullscreen` for `app://postapad` and the embed origins; allow `media` for `app://postapad` only when the request is for video alone (the camera, to scan a pairing QR code: `details.mediaTypes` of the request handler or `details.mediaType` of the check handler must be `video`; audio, or audio with video, is denied); deny everything else (microphone, geolocation, notifications, midi, pointerLock, openExternal, idle-detection, storage-access, window-management, display-capture, `clipboard-read`, …).
- `setDevicePermissionHandler` → `false`; the session's `select-hid-device`, `select-serial-port`, `select-usb-device` and every web contents' `select-bluetooth-device` → cancel (without a handler Electron would pick the first Bluetooth device); `setDisplayMediaRequestHandler` not set (denied).
- `login` (HTTP auth): no handler, so Electron's default (cancel) applies. `certificate-error`: no handler, Electron's default (reject).

### 5.4 Downloads

`session.on("will-download")`: allow only items whose URL is `blob:app://postapad/…` or a `data:` URL started by an `app://postapad` page (the web app's existing "save file" paths); show the native save dialog (`item.setSaveDialogOptions` with the suggested file name, default folder Documents). Everything else: `item.cancel()`. The web app prefers `saveFile` (section 6) where it knows it runs on desktop.

## 6. Preload API

`window.postapadDesktop`, exposed with `contextBridge.exposeInMainWorld`. Types in `packages/core/src/platform/desktop-api.ts` (types only, no DOM/Node/Electron imports). The web app reaches it only through its platform bridge (`apps/web/src/platform/electron.ts`), never by importing Electron.

Preload rules:

- No `ipcRenderer`, `ipcRenderer.on`, generic `send`/`invoke`, Node module or Electron object is exposed. Each member calls one fixed channel (`pp:<name>`).
- Arguments are copied into fresh plain values before sending (`String(x)`, `Number(x)`, explicit object literals), so a page cannot pass getters or prototypes.
- Listener members (`onFrame`, `onChanged`, …) register one internal `ipcRenderer.on` per channel and fan out to page callbacks; the callback receives only the payload (never the IPC event). They return an unsubscribe function.
- The exposed object is frozen.

The interface is not repeated here: [`packages/core/src/platform/desktop-api.ts`](../packages/core/src/platform/desktop-api.ts) is its only definition (types plus the constant tables `DESKTOP_GLOBAL`, `SHELL_API`, `CHANNELS`, `CHANNEL_KINDS`; no DOM, Node or Electron import). The preload (`apps/electron/src/preload/index.ts`) implements `PostapadDesktop`, main (`apps/electron/src/main/ipc.ts`, `policy.ts`) types its replies and argument checks with the same types (`DesktopBoot`, `DesktopInfo`, `VaultRef`, `BackendRequest`, `SaveFileRequest`, `SaveFileResult`, `UpdateState`, `OpenedFile`, `OpeningProgress`), and the web app uses `PostapadDesktop<SidecarFrame | HostFrame, HelloResult>` (`apps/web/src/platform/types.ts`): core must not depend on `packages/sidecar-client`, so the wire types are type parameters. Neither side keeps a local copy.

Members, in short: `shellApi`, `os`; `info()`; `vault.{current, recent, choose, openDefault, open, forget, reveal, onChanged, onOpening}`; `backend.{open, request, cancel, onFrame, close}`; `window.{setAlwaysOnTop, isAlwaysOnTop, focus, setTitleBarColor}`; `openExternal(url)`; `saveFile(opts)`; `files.onOpen(cb)`; `update.{check, download, install, onState}`; optional `webLayer.{state, download, cancel, apply, applyAnyway, prepared, booted, bootFailed, onState, onPrepare}`; optional `dialogs.{onAsk, answer}`; optional `github.{status, connect, disconnect, request, syncState}`; optional `ai.{keys.{has, set, remove}, declare, configure, request, abort, onEvent, agy}`; optional `plugins.{declareNet, downloadFromUrl}` (section 17; detected by its presence, not by `SHELL_API`); optional `remoteAccess.{state, start, stop, admin, peer, onState}` (section 18). `SHELL_API` (now 10; `dialogs` exists from 5, `ai` and `github` from 6, `ai.agy.check`/`confirm` and `github.getBlobs` from 7; older shells have none, the web app keeps AI closed and hides the git backup) increases whenever a member is added or changed, or the shell starts allowing something the web app relies on: from 8 the shell opens pane windows (`?view=pane`, the group view in its own window) and admits one AI origin more, reserved for the opt-in web search server; from 9 the page may open relay WebSockets (`wss:`, loopback `ws:`: the header and the network filter admit them from the app page) and use the camera (video only), and the save dialog knows the `age` kind; from 10 the shell has the `remoteAccess` group (the open vault's embedded server, section 18), and the web app shows Settings > Remote access only when `shellApi` is at least 10 and the group is there (`REMOTE_ACCESS_SHELL_API`). On an older shell the web app hides sharing and QR scanning (`shellAllowsRelay`, `shellAllowsCamera`), hides the groups window and leaves the web search origin out of its declaration when the providers already fill the old limit. The web app accepts any shell at or above `MIN_SHELL` (now 4; also written to `release.json` as `minShell`) and feature-detects newer members, so a downloaded web layer still runs on an older shell.

`shellApi`, `os` are constants read once by the preload with a single synchronous call at load (`sendSync("pp:boot")`), so the page can pick its platform before the first render.

## 7. IPC validation in main

**Sender check** (every channel, before anything else, `trusted()` in `ipc.ts` over `isTrustedSender` in `policy.ts`): `event.senderFrame` exists, is the top frame of its page (`senderFrame === event.sender.mainFrame`), belongs to a window main created (the `webContents` id is in main's window registry), and its URL has origin `app://postapad`. A foreign sender is refused: `invoke` channels reject with `rejected`, `send` channels are dropped, `pp:boot` returns `null`; main logs `ipc-rejected` with the channel name only. The one exception: `pp:boot` runs while the preload loads, before the first commit, when the frame URL is still empty; only that channel treats the empty URL as `app://postapad/`. The static start-up page (`data:` URL) gets nothing.

**Argument checks** are explicit (no casts) and count the arguments too: "none" means a call with any argument is refused, "one" means exactly one. A failure rejects the `invoke` promise with `invalid-argument:<rule>` (`pp:open-external` resolves `false` instead), answers `pp:sc:req` with a `bad-request` error frame, or drops a `send`; main logs `ipc-invalid` with the channel and rule name, never the value. Nothing else happens on a refused call (no dialog, no OS call, no sidecar write).

Kinds: `sync` = renderer `sendSync`, main `ipcMain.on` returning `event.returnValue`; `invoke` = renderer `invoke`, main `ipcMain.handle`; `send` = renderer `send`, main `ipcMain.on`, no reply. The kinds are `CHANNEL_KINDS` in core.

<!-- ipc-requests:start -->
| Channel | Kind | Member | Arguments (schema, limits) | Returns / does |
| --- | --- | --- | --- | --- |
| `pp:boot` | sync | `shellApi`, `os` | none | `DesktopBoot {shellApi, os}`; `null` when refused. Sent once per document before any page script, so it also marks a new page for `pp:ai:declare` and `pp:plugins:declare-net` (top frame only; main remembers that frame's process and routing id, and the AI channels accept only that frame; a refused boot leaves the window with nothing declared and nothing to declare into) |
| `pp:info` | invoke | `info()` | none | `DesktopInfo` (versions; sidecar fields from the last `$hello`, else `null`) |
| `pp:vault:current` | invoke | `vault.current()` | none | `VaultRef \| null` from userData `vaults.json` |
| `pp:vault:recent` | invoke | `vault.recent()` | none | `VaultRef[]` |
| `pp:vault:choose` | invoke | `vault.choose()` | none | native folder dialog (parent: the sender's window), folder rules of section 9; `VaultRef \| null` (cancelled) |
| `pp:vault:default` | invoke | `vault.openDefault()` | none | creates and opens `Documents\Postapad`; `VaultRef` |
| `pp:vault:open` | invoke | `vault.open(id)` | one: string 1–64 chars of `[A-Za-z0-9_-]`; must be in the recent list (else rejects) | switches every window; `VaultRef` |
| `pp:vault:forget` | invoke | `vault.forget(id)` | one: as `pp:vault:open` | removes the recent entry, the GitHub token stored for the vault (memory and `git-auth.json`) and its git sync state files (`git-state/<vault id>.json`, `.base.json`), never touches vault files; `void` |
| `pp:vault:reveal` | invoke | `vault.reveal(noteId?)` | none, or one ULID (26 Crockford base32 chars, any case) | with id: `$locate` → join with the root main holds → confinement check → `shell.showItemInFolder`; without: `shell.openPath(root)`; `void` |
| `pp:sc:open` | invoke | `backend.open()` | none | closes this window's previous connection, `$open`s a new one; `BackendSession {conn, epoch, hello}` |
| `pp:sc:req` | send | `backend.request(req)` | one plain object with exactly `id`, `method`, `params`; `id` safe integer ≥ 1 and not in flight for this window; `method` 1–64 chars and in `RENDERER_METHODS` (never `$…`); `params` passes `validateParams` (below); serialized frame ≤ `maxFrameBytes`; in-flight count < `maxInFlightPerConn` | renumbers to a main-unique wire id, sets `conn`, writes one line to the sidecar; the answer comes on `pp:sc:frame`. A bad envelope is answered with `{t:"res", ok:false, error:{code:"bad-request"}}`; a bad method, params or size with `unknown-method`, `bad-params` or `too-large`; `busy`/`unavailable` when over the limit or down |
| `pp:sc:cancel` | send | `backend.cancel(id)` | one safe integer ≥ 1 | cancels this window's request if it is cancellable (`verify`, `searchCandidates`, `listForeign`); no reply |
| `pp:sc:close` | invoke | `backend.close()` | none | `$close` this window's connection; `void` |
| `pp:window:always-on-top` | invoke | `window.setAlwaysOnTop(on)` | one `boolean` | the sender's own window, level `floating`; returns the resulting state |
| `pp:window:is-always-on-top` | invoke | `window.isAlwaysOnTop()` | none | the sender's own window state; `boolean` |
| `pp:window:focus` | invoke | `window.focus()` | none | the sender's own window: restore if minimised, show, focus; `void` |
| `pp:window:title-bar` | invoke | `window.setTitleBarColor(c)` | one string `#rrggbb` | Windows: `setTitleBarOverlay` on the sender's own window (glyph colour chosen for contrast); elsewhere a no-op; `void` |
| `pp:open-external` | invoke | `openExternal(url)` | one string ≤ 8 KiB that `new URL` parses; protocol `http:`, `https:` or `mailto:`; no username or password; for http(s) a non-empty host | `shell.openExternal(url)`; `true`, or `false` when refused or failed |
| `pp:save-file` | invoke | `saveFile(opts)` | one `SaveFileRequest` with exactly `suggestedName`, `bytes`, `kind`: `suggestedName` 1–200 chars, none of `/ \ : * ? " < > \|`, no control characters, not `.`/`..`; `bytes` a `Uint8Array` ≤ 512 MiB; `kind` one of `zip`, `md`, `pdf`, `json`, `tex`, `age` (`age` = encrypted share bundle, named `x.zip.age`; the filter matches the last extension; shell API 9, the web app downloads in the browser on an older shell) | native save dialog (default folder Documents, filter by `kind`); writes a temp file next to the target, then renames; never writes without the dialog; `"saved" \| "cancelled"` |
| `pp:files:ready` | send | (inside `files.onOpen`) | none | marks the window as subscribed and delivers queued `OpenedFile`s on `pp:files:open` |
| `pp:update:check` | invoke | `update.check()` | none | one update check (section 15); the state arrives on `pp:update:state`; `void` |
| `pp:update:download` | invoke | `update.download()` | none | opens the Release page of the offered version in the default browser; `void` |
| `pp:update:install` | invoke | `update.install()` | none | always rejects `unsupported` (no in-app install in this version) |
| `pp:ai:keys:has` | invoke | `ai.keys.has(id)` | one provider id (`[a-z0-9][a-z0-9-]{0,39}`) | `boolean`; there is no getter for a key |
| `pp:ai:keys:set` | invoke | `ai.keys.set(id, key)` | two: provider id; key 1–2048 printable ASCII chars without spaces | binds the key to the base origin this window configured for the provider; encrypts with `safeStorage`, atomic write (fsync, rename) of `ai-keys.json` in userData; rejects `not-configured`, `keychain-unavailable` when the OS cannot encrypt, or `store-unreadable` when the existing file cannot be read now; `void` |
| `pp:ai:keys:remove` | invoke | `ai.keys.remove(id)` | one provider id | deletes the stored key; `void` |
| `pp:ai:declare` | invoke | `ai.declare(origins)` | one array of at most 20 bare origins (`scheme://host[:port]`, normalized, passing `checkEndpoint` for the desktop) | once per page load, at startup: the only origins this window may reach through main until the next page's `pp:boot` (none while AI is off). Only the first call after the page's own `pp:boot` counts: a second call rejects `already-declared`, a call with no `pp:boot` before it (or after the renderer crashed) rejects `not-started`, a malformed list locks the window to no origin. A popup's list is cut down to the origins its opener has declared (the opener can script it); when the opener's new page has started but not declared yet (they reload together), the answer waits for the opener's declaration, so the order does not matter. A popup whose opener is closed or crashed is locked to nothing and the call rejects `opener-gone` (the app then says to open the window again from the main window). So after adding a provider, a popup can use it only once the main window has reloaded and declared it, and the popup has loaded again Navigation events never change it, so their timing against the page's messages does not matter; `void` |
| `pp:ai:configure` | invoke | `ai.configure(id, baseUrl)` | two: provider id; base URL that passes `checkEndpoint` for the desktop | registers, for this window only, the only URL prefix the proxy may send that provider's requests (and key) to; rejects `not-admitted` when its origin was not declared at load (reload needed); `void` |
| `pp:ai:request` | send | `ai.request(req)` | one plain object with exactly `id`, `providerId`, `method` (`GET`/`POST`), `url` ≤ 8 KiB, `headers` (≤ 64, valid names, values ≤ 8 KiB without CR/LF/NUL), `body` (string ≤ 8 MiB or `null`; `null` for GET) | refuses a URL outside the base this window configured for the provider before any socket; swaps `AI_KEY_PLACEHOLDER` for the stored key; `redirect: manual`; streams `pp:ai:event` to the sender with the exact key removed from headers and from the body, also across chunk borders (other text untouched); a bad envelope with a valid id is answered with an `error` event |
| `pp:ai:abort` | send | `ai.abort(id)` | one safe integer ≥ 1 | aborts this window's request with that id; another window's id is ignored |
| `pp:ai:agy:status` | invoke | `ai.agy.status()` | none | `{ enabled, available, name, version, checkedVersion, confirmed }` (never starts the program; `version` only once read by check, choose or a run): whether main has a runnable Antigravity CLI (the stored choice, else `agy` on PATH) and its file name only, never the folder |
| `pp:ai:agy:choose` | invoke | `ai.agy.choose()` | none | main opens a file picker over the sender's window; a chosen file is kept (`ai-agy.json` in userData, atomic write) only if it is an absolute existing file (on Windows `.exe`/`.com`); returns the new status |
| `pp:ai:agy:check` | invoke | `ai.agy.check()` | none | main runs the CLI once with `--version` (fixed argument, no shell, own empty temp folder, ended after 10 s) and returns the status with `version`; the page calls it only after the provider was added |
| `pp:ai:agy:confirm` | invoke | `ai.agy.confirm()` | none | when the installed version is readable and not the checked one, main asks the user in an OS dialog (never answerable by the page) whether to allow that exact version, keeps a yes in `ai-agy.json`, and returns the status; runs of an unchecked, unconfirmed or unreadable version are refused in main |
| `pp:ai:agy:run` | send | `ai.agy.run(req)` | one plain object with exactly `id` (safe integer ≥ 1) and `prompt` (non-empty string, ≤ 2 MiB) | starts the CLI with fixed arguments, `shell: false`, a minimal environment, the prompt on stdin; no path or argument comes from the page; streams `pp:ai:agy:event`; ends with `error` on timeout (5 min), output over 4 MiB, a non-zero exit or a start failure; a bad envelope with a valid id is answered with an `error` event |
| `pp:ai:agy:abort` | send | `ai.agy.abort(id)` | one safe integer ≥ 1 | kills this window's run with that id and its whole process tree; another window's id is ignored |
| `pp:github:status` | invoke | `github.status()` | none | `DesktopGitStatus` of the current vault (target, state, expiry, `sessionOnly`, `canRemember`); never the token |
| `pp:github:connect` | invoke | `github.connect(req)` | one `DesktopGitConnectRequest` with exactly `owner` (GitHub owner rules), `name` (1–100 of `[A-Za-z0-9._-]`, not `.`/`..`), `branch` (`null` or a valid branch name), `token` (string 1–512 chars), `remember` (boolean) | section 13.1: one `GET /repos/{owner}/{name}` with the candidate token through the pinned fetch; kept (safeStorage, or memory) only when GitHub answers 200 and `permissions.push`; `DesktopGitReply<{status, repo}>` |
| `pp:github:disconnect` | invoke | `github.disconnect()` | none | forgets the current vault's token (memory and `git-auth.json`); `void` |
| `pp:github:sync-state` | invoke | `github.syncState(op, arg?)` | one object with exactly `op` (`load`, `save`, `loadBaseIndex`, `saveBaseIndex`, `getBlobIds`, `putBlobIds`, `clear`) and an `arg` that fits it (`load`/`clear`: none; `save`: a `SyncState` object with `v: 1`, at most 1 MiB; `loadBaseIndex`: a commit sha; `saveBaseIndex`: `{commit, entries[]}`, at most 500 000 entries; `getBlobIds`: up to 100 000 key strings; `putBlobIds`: up to 100 000 `{key, sha}`) | git sync state of the current vault in userData `git-state/` (section 13.1); the vault is always the one the windows have open, never an argument; atomic write (temp file + rename), main is the only writer; `load`/`getBlobIds` answer the stored value, the others `void`; no vault open rejects |
| `pp:github:request` | invoke | `github.request(op, args)` | one object with exactly `op` (a `RepoTransport` method name: `getRepo`, `getHead`, `getCommit`, `compareCommits`, `getTree`, `getBlob`, `createBlob`, `createTree`, `createCommit`, `updateRef`, `listPathHistory`) and `args` (array) | per-op argument check (`github/ops.ts`: shas, repo paths, sizes, branch = the pinned branch), then the transport over the pinned fetch; `DesktopGitReply<T>`; a refused op answers `blocked` (the transport's never-retried code) without a request |
| `pp:web:state` | invoke | `webLayer.state()` | none | not implemented yet: rejects `unsupported` (will return `WebLayerState`) |
| `pp:web:download` | invoke | `webLayer.download()` | none | not implemented yet: rejects `unsupported` |
| `pp:web:cancel` | invoke | `webLayer.cancel()` | none | not implemented yet: rejects `unsupported` |
| `pp:web:apply` | invoke | `webLayer.apply()` | none | not implemented yet: rejects `unsupported` |
| `pp:web:apply-anyway` | invoke | `webLayer.applyAnyway()` | none | not implemented yet: rejects `unsupported` |
| `pp:web:prepared` | send | `webLayer.prepared(token)` | one string `[0-9a-f]{16}` | not implemented yet: ignored, no reply |
| `pp:web:booted` | send | `webLayer.booted(id)` | one: release id or `null` (embedded) | not implemented yet: ignored, no reply |
| `pp:web:boot-failed` | send | `webLayer.bootFailed(id)` | one: release id or `null` (embedded) | not implemented yet: ignored, no reply |
| `pp:dialog:ready` | send | (inside `dialogs.onAsk`) | none | marks the window's page as able to show main's messages (until it navigates, reloads or closes) |
| `pp:plugins:declare-net` | invoke | `plugins.declareNet(origins)` | one array of at most 100 plugin network origins (`https://host[:port]`, or `http://` on `localhost`/`127.0.0.1`; the plugin API's `isNetOrigin`), stored as `URL.origin` writes them | main window only (rejects `not-main-window` elsewhere), once per page load, from the frame that sent the page's `pp:boot` (else `not-started`; a second call rejects `already-declared`): the request filter admits fetches and sockets of the page's net frame (a hidden child frame, `/plugin-net.html`) to exactly these origins until the next `pp:boot`, the renderer's end or the window's close (section 17); `void` |
| `pp:plugins:request-net` | invoke | `plugins.requestNet(req)` | one object with exactly `origin` (one plugin network origin), `plugin`, `label` (strings, at most 100 chars), `replaces` (an origin or `null`) and `kind` (`slot` or `enable`) | main window only (rejects `not-main-window`), after the page's declaration (else `not-started`); one question per window (else `"busy"`). Main shows an OS dialog naming the origin (never answerable by the page); only a yes adds the origin to the declared list (`"granted"`, else `"denied"`); a page that reloaded meanwhile gets `not-started` |
| `pp:plugins:narrow-net` | invoke | `plugins.narrowNet(origins)` | one array as for `declare-net` | main window only, after the declaration; keeps only the declared origins the array also names (never adds); `void` |
| `pp:plugins:download` | invoke | `plugins.downloadFromUrl(url)` | one string | main window only (rejects `not-main-window`); one download per window (else `{ok: false, error: "busy"}`). Main checks the URL (https, a host, no user name or password, at most 2048 chars), asks the user in an OS dialog naming the address (never answerable by the page), then downloads with main's own fetch (no session, so no cookies), redirects followed by hand (https only, at most 5), only a 200 answer, at most 11 MiB, 60 s in all. Returns `DesktopPluginDownload`: `{ok: true, bytes, name}` (`name`: the last path segment reduced to `[A-Za-z0-9._-]`) or `{ok: false, error}` with `cancelled`, `invalid-url`, `too-large`, `http`, `network`, `timeout`, `busy`. The page verifies the bytes like a picked file; main never installs anything. The log gets the size or the error only, never the URL |
| `pp:remote:state` | invoke | `remoteAccess.state()` | none | main window only (rejects `not-main-window`); `RemoteAccessState` of the open vault: whether the engine can serve, the user's on/off and last bind and port, the listening address and the server key's fingerprint while running, the last error; never a path or a key |
| `pp:remote:start` | invoke | `remoteAccess.start(config)` | one `RemoteAccessConfig` with exactly `bind` (`loopback`, `lan`, `tailscale`) and `port` (integer 1024–65535) | main window only; section 18: main turns the choice into an address itself (the page never names one), asks in an OS dialog before a `lan` or `tailscale` bind (never answerable by the page), then sends `$serve start`; a success is remembered per vault. `RemoteAccessState`, with `error` `declined`, `no-tailscale`, `port-in-use`, `no-vault`, `unsupported` or `failed` when it did not start |
| `pp:remote:stop` | invoke | `remoteAccess.stop()` | none | main window only; remembers "off" for the vault, then `$serve stop` (the engine writes the live edits first); `RemoteAccessState` |
| `pp:remote:admin` | invoke | `remoteAccess.admin(method, params)` | one object with exactly `method` (`invites.create`, `invites.list`, `invites.revoke`, `members.list`, `members.setRole`, `members.remove`) and `params` (a plain object, at most 4096 chars as JSON) | main window only; `$serve admin` on the local admin path (section 18): the engine checks the parameters again and refuses the `owner` role; `RemoteAdminReply` (`{ok: true, value}` or `{ok: false, code}`). The log gets the method and error code only, never an invite code |
| `pp:remote:peer` | invoke | `remoteAccess.peer(call)` | one `RemotePeerCall` (checked by `checkRemotePeerCall`): `open` with `peer` (64 lowercase hex, the paired device's key), `send` with `session`, `channel` (`rpc`, `sync`, `awareness`, `policy`) and `data` (base64, at most 1.5 million chars), `poll` with `session` and optional `waitMs` (capped at 2000), or `close` with `session`; no other keys | main window only; a paired device reaching this vault through the relay: the page authenticated the device's key against the pairing record and carries its session messages, main hands them to the engine's `$serve` as `peer-open`, `peer-send`, `peer-poll` and `peer-close` (section 18). `RemoteAdminReply` |
| `pp:dialog:answer` | send | `dialogs.answer(id, index)` | two safe integers: question id, button index | answers a question open in the sender's own window; an unknown id, another window's question or an index outside its buttons is dropped |
<!-- ipc-requests:end -->

Main → renderer events (main sends them with `webContents.send` to app-origin windows only; it registers no handler for them, and the preload hands the page only the payload, never the IPC event):

<!-- ipc-push:start -->
| Channel | Kind | Member | Payload | Sent to |
| --- | --- | --- | --- | --- |
| `pp:vault:changed` | push | `vault.onChanged` | `VaultRef \| null` | every app window, which then reloads |
| `pp:vault:opening` | push | `vault.onOpening` | `OpeningProgress {done, total}` | every window while a large vault opens |
| `pp:sc:frame` | push | `backend.onFrame` | sidecar `res`/`progress` (to the requesting window), `evt`/`status` and host `link` frames (to every window of the vault), in sidecar order | section 8 |
| `pp:files:open` | push | `files.onOpen` | `OpenedFile[]` (base names only, never a path) | the main window, after `pp:files:ready` |
| `pp:update:state` | push | `update.onState` | `UpdateState` (notes as plain text) | every app window |
| `pp:ai:event` | push | `ai.onEvent` | `AiProxyEvent`: `head` (status, headers), `chunk` (text), `end`, or `error` (kind, message without keys), by request id | the window that made the request; its requests are aborted when it is destroyed or navigates, and its declaration is dropped at the next page's `pp:boot`, when its renderer is gone, or with the window |
| `pp:ai:agy:event` | push | `ai.agy.onEvent` | `AgyEvent`: `chunk` (text), `end`, or `error` (kind, message), by request id | the window that started the run; its runs are killed when it is destroyed or navigates |
| `pp:web:changed` | push | `webLayer.onState` | `WebLayerState` (notes as plain text) | every app window (not sent yet) |
| `pp:web:prepare` | push | `webLayer.onPrepare` | token, 16 lowercase hex | every app window before a layer switch (not sent yet) |
| `pp:remote:changed` | push | `remoteAccess.onState` | `RemoteAccessState` | every app window, after each start, stop and automatic start |
| `pp:dialog:ask` | push | `dialogs.onAsk` | `ShellQuestion {id, type, message, detail, buttons, defaultId, cancelId}` (plain text, no paths; notices only, section 7) | the window the notice is about, after `pp:dialog:ready` |
<!-- ipc-push:end -->

`validateParams` (from `packages/sidecar-client/src/protocol.ts`, the same table the client is typed by) checks per method: exactly the allowed keys; types; ids are ULIDs; `expectedRev` strings ≤ 64 chars; `text` strings ≤ `maxNoteBytes` UTF-8 bytes; `bytes` base64 strings whose decoded size ≤ `maxBlobBytes`; arrays ≤ `maxReadMany`/`maxBatchItems`; `chunkSize` integer 1–1000; `retention` numbers finite and non-negative; vault file `name` on the allowlist. **Path-like strings** (`group`, `from`, `to`, `path`, attachment `name`) are rejected when they contain `\`, `:`, NUL or a control character, start with `/`, or contain a `.` or `..` segment. The sidecar enforces the full rules again (SIDECAR.md section 12); main's check is a cheap first fence so an absolute path never even reaches the sidecar.

**Main's notices** (an error such as a folder that cannot be a vault, the storage engine stopping) go to the page of the window they are about as `pp:dialog:ask` and show as an in-app modal (`apps/web/src/desktop/ShellDialog.tsx`); the page answers with the button index, and a window in the background flashes in the taskbar. Main uses the OS message box only when that page does not listen: the static start-up screen, a web layer older than the `dialogs` group, or no window. The preload holds a notice that arrives before the page subscribes. A page that navigates or reloads passes an unanswered one-button notice to its next page (a vault switch that fails reloads every window right after its error); other questions, and everything when the window closes, get their `cancelId`. Notices carry no paths. **A question whose answer grants something is never sent to the page**: the renderer is untrusted and could answer it itself, so the question before a folder becomes the vault, and the start-up failure question, are always OS dialogs. In an automated run (unpackaged with `POSTAPAD_USER_DATA`) main never shows an OS message box: it logs `native-dialog-in-test` and answers with `cancelId`, so a test fails instead of hanging; tests answer the folder question with `POSTAPAD_TEST_CONFIRM=ok|cancel` (each question is recorded in `userData/test-confirm.jsonl`). File open/save pickers stay native (tests stub them).

Adding a channel: add it to `CHANNELS` and `CHANNEL_KINDS` in core, register it in `ipc.ts` through `handle()` (or `ipcMain.on` with `trusted()` first), add a row above and malformed/valid cases in `ipc.test.ts`, and bump `SHELL_API`. The test fails until all of them agree.

## 8. Main ↔ sidecar

Lifecycle details are in SIDECAR.md sections 2, 5, 9 and 10. Main's side:

- **Spawn** (`sidecar/host.ts`): `child_process.spawn(bin, ["sidecar", "--vault", root, "--create"?, "--cache-dir", <userData>/vault-cache], { shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], cwd, env: minimalEnv })`. Arguments are an array (no shell, so no quoting or injection through a folder name); `root` is the folder main holds for the chosen vault, never a string from the renderer.
- **Binary path** (`sidecar/binary.ts`, pure and unit-tested): packaged → `join(process.resourcesPath, "bin", "postapad.exe")` (`postapad` elsewhere), shipped by electron-builder `extraResources` inside the install folder (per-user, not writable by other users); `cwd` = `process.resourcesPath`. Unpackaged only: `POSTAPAD_BIN` if set, else the cargo `target/debug` build; `cwd` = the binary's folder. A packaged app never reads `POSTAPAD_BIN` (nor `POSTAPAD_USER_DATA`, `POSTAPAD_WEB_ROOT`, `POSTAPAD_VAULT`, `POSTAPAD_UPDATE_FEED`, `POSTAPAD_GITHUB_API`), so an environment variable cannot swap the binary, profile, web files, vault or update feed of an installed app.
- **Environment**: `minimalEnv` keeps only `SystemRoot`, `TEMP`, `TMP` and `PATH` (Windows) or `PATH` and `TMPDIR` (others); no `NODE_OPTIONS`, no user-controlled variables.
- **Handshake**: `$hello` with `accept = {min: 1, max: 1}`; mismatch → close stdin, send `link down` with reason, show "the app's storage engine does not match; reinstall". Then `$open` each window's connection.
- **Connections**: one per window (`webContents`). Opened by `backend.open()`; closed on `backend.close()`, on main-frame navigation or reload of that window (`did-start-navigation` with `isMainFrame`), on `render-process-gone`, and on window close.
- **Request path**: renderer `pp:sc:req` → validation (section 7) → main renumbers `id` to a wire id unique across all windows and remembers `(wire id) → (window, renderer id)` → one line on stdin. Back-pressure: Node queues the stdin writes in memory; main never drops a request (the per-connection in-flight limit bounds the queue).
- **Frame path, one ordered channel**: main reads stdout line by line (cap = `maxFrameBytes`; an overlong or unparseable line from the sidecar = protocol violation → treat as a crash), parses, and:
  - `res`/`progress`: maps the wire id back, restores the renderer's `id` and sends it with `webContents.send("pp:sc:frame", frame)` to that window only;
  - `evt`/`status`: sends the same frame to every window of the vault;
  - in stdout order, synchronously in the read loop, so each window receives its frames in sidecar order. Main never uses `invoke` replies for responses (that would be a second channel with no order relative to events).
- **Host frames**: `link up/down` (SIDECAR.md section 10) on the same channel.
- **stderr**: each line is parsed as the sidecar's JSON log line and appended to the main log (section 12); a line that is not valid JSON or longer than 4 KiB is dropped and counted.
- **Not forwarded**: `$` host methods (main calls them itself), any absolute path, anything from a sender that failed the sender check.
- **Quit**: on `before-quit`, ask every window to flush pending saves (the web app's existing flush on `pagehide`), close the sidecar's stdin, wait up to 5 s for exit, then kill. Quitting never waits on the network.

## 9. Vaults (paths stay in main)

- Main stores the recent list in `userData/vaults.json`: `[{id, path, name, lastOpenedAt, vaultId?}]`, `id` random (not the path); `vaultId` is the id from the vault's `.postapad/vault.json` when it was last opened. The renderer only ever sees `VaultRef`.
- **Choosing a folder** (`vault.choose`): reject (with a dialog in main) the root of a drive, the user's home folder itself, system folders (`%WINDIR%`, `%ProgramFiles%`, `%ProgramData%`, the app's install folder, userData), a folder inside another open vault's `.postapad/`, and network paths that do not answer. Warn but allow a folder that already has many non-Markdown files.
- **Default**: `Documents\Postapad`, created on first run with the user's consent in the first-run screen ("choose another folder" offered).
- **Asking before opening** (`apps/electron/src/main/vault/folder-state.ts`, `folder-prompt.ts`): every opening the user starts (Open folder, the default folder, a recent vault) first reads the folder (read-only, at most 20,000 entries, dot folders and links skipped like the vault scan) and shows a native question with the path, the counts and every warning that applies. Cases: missing (only the default folder is created) or empty, OS files and an unfinished `.postapad` not counting → make a new vault; not empty and never a vault, or a vault whose `.postapad` is gone → warning, Cancel is the default; a vault not opened at this path (another computer, a sync folder, a backup, a copy) → warning; the vault opened here before → plain question. Extra warnings: inside another vault, vaults inside it, a code project or program folder (`.git`, `package.json`, `node_modules`, ...), the same vault id at another path that still holds it (a copy), another vault in a known vault's place, a newer format (read-only), an unreadable `vault.json`. Another note app in the folder (Obsidian, Logseq, Foam) is mentioned but does not make the folder risky. The question is shown over the window that asked. Refused: a file, a `.postapad` that is a file or link. On Windows `Documents\Postapad` also matches an unrelated `postapad` folder, which is why the default goes through the same check.
- **Start-up** re-opens the last vault without a dialog only when it is still the same vault (same `vaultId`, valid `vault.json`, no nesting; a copy elsewhere does not matter here); otherwise the chooser opens.
- **One vault at a time** in this version: switching closes every window's connection, stops the old sidecar, starts the new one, and reloads the windows (each window re-opens its connection).
- Uninstalling never removes the vault folder or userData.

## 10. Single instance and file associations

- `app.requestSingleInstanceLock()`; a second launch passes its command line to the first instance (`second-instance` event) and exits. The first instance restores and focuses its main window, then handles any file arguments.
- **File association**: electron-builder `fileAssociations: [{ ext: "md", name: "Markdown document", role: "Editor" }]` registers Postapad in "Open with" for the current user. It does not claim the default handler (Windows asks the user).
- **Argument handling** (first launch: `process.argv`; later: `second-instance` argv):
  1. Ignore arguments that start with `-` (Chromium switches) and the executable itself. At most 20 files per launch.
  2. Each remaining argument must be an absolute path to an existing regular file (not a link) with extension `.md` (case-insensitive) and size ≤ 16 MiB; otherwise `unreadable`.
  3. Inside the open vault (compared on the canonical path, case-insensitively on Windows, with a separator boundary): `$resolve` the vault-relative path → `{kind:"note", noteId}`; if the file is not a note (foreign), offer it as `external`.
  4. Outside the vault: read the bytes; valid UTF-8 → `{kind:"external", name: <basename>, text}`; else `unreadable`/`not-utf8`. The web app offers "Import as a new note" (a copy with a new id in the open vault). The original file is never written.
  5. Deliver on `pp:files:open` to the main window; queue until its page has subscribed.
- No absolute path is ever sent to the renderer; `name` is the base name only.
- Custom URL protocol (`postapad://`) is not registered.

## 11. Window state

- `userData/window-state.json`: for the main window `{x, y, width, height, maximized}`; for note windows only `{width, height}` (the fallback size). A note window opens where the web app remembered it (the `left`/`top`/`width`/`height` features of `window.open`), if that is on a screen.
- On restore, the rectangle must intersect a current display's work area by at least 100 × 100 px; otherwise the window is centred on the primary display. Minimum size 480 × 360. Values are integers within ±32 768; anything else is ignored.
- Saved on `close` and on move/resize (coalesced; saving is not ordering-sensitive). Written atomically (temp file, rename). A corrupt file is ignored and replaced.

## 12. Logs

- `userData/logs/main.log`: JSON lines, rotated at 1 MiB to `main.1.log` (two files kept). Default level: lifecycle (start, quit, vault opened/closed, sidecar spawned/exited with exit code, update states) and errors. A verbose level is opt-in from the app's debug settings and turns itself off after restart.
- **Never written**, at any level: note text or titles, file and folder names inside a vault, the vault path (written as `<vault>`), the user's home path (written as `~`), URLs from notes or passed to `openExternal` (scheme only), IPC argument values, clipboard content, API keys or tokens, update feed credentials.
- Allowed: note ids, method and channel names, counts, sizes, durations, error codes, OS error kinds, versions.
- Sidecar stderr lines are already redacted by the sidecar; main still applies the path replacements above before writing them.
- The "Debug information" view of the web app may show these logs to the user; it never sends them anywhere.

- Renderer console warnings and errors of an app window's main frame (never a plugin or embed frame; an uncaught error is a console error in Chromium) are written to `main.log` as `renderer-warning` / `renderer-error` with the error class, source file name and line only, never the message text, and counted per window (the first 50 pass, then one in 20). Main reads them from the `console-message` event; there is no preload API for it.

### Debug log window

Help > Debug log (Ctrl+Alt+Shift+L) opens `app://postapad/?view=debug` (allowed by `decideWindowOpen` as the `debug` window kind). Every window of the session records into an in-memory ring buffer (20,000 entries) and shares it live over the BroadcastChannel `postapad:debug`; the debug window lists them with level, category and text filters, pause, clear, copy and export as `.jsonl`. The level (error, warn, info, debug, trace; default info) is Settings > Advanced and is stored in the localStorage key `postapad:debug-level`. Clicks, keys, focus, drag and form events are logged in the capture phase with a target descriptor (tag, role, `data-testid`, ancestors' testids, a short label only for test-id controls outside the user's text). Typed characters, note text, secrets and file paths beyond the base name are never recorded and nothing is sent anywhere.

## 13. Network

- Default: **no request leaves the machine.** The renderer is limited by the CSP (no remote images or fonts; the connect lock leaves `connect-src 'self'` until the user enables a sharing relay or grants a plugin a network origin, section 4). Main makes requests only for an update check the user started (or opted into at start-up), and for the download the user then asks for.
- The update check (section 15) is the one request main makes (plus the rate-limit fallback below): `GET https://api.github.com/repos/postapad/postapad/releases?per_page=30`, https only, host allowlist `api.github.com`, redirects refused, `User-Agent: Postapad-desktop` and no other identifying data, 10 s timeout per attempt, up to 3 attempts with backoff (network errors and 5xx only), body capped at 2 MiB. A loopback test feed (`POSTAPAD_UPDATE_FEED`) is honoured only by an unpackaged app.
- Rate-limit fallback (packaged app only): when the API answers 403 with `X-RateLimit-Remaining: 0` or 429, main reads `GET https://github.com/postapad/postapad/releases.atom` instead (exactly this URL; redirects refused, same timeout, retry and 2 MiB cap), and does not ask the API again before the reset time (capped at 60 min). Reason: anonymous API calls are limited to 60/h per IP while the feed still answers. Entries count only when the tag is `v<semver>` and the title is exactly `Postapad <version>` (the Release title; a pushed tag whose draft is unpublished has none).
- The second host request is the app content (web layer) check, made together with the one above: `GET https://postapad.isaack.dev/release.json` and `release.json.sig` (manifest capped at 2 MiB, signature at 4 KiB), then, only after the user presses Download, each missing file as `https://postapad.isaack.dev/<path>?h=<hash prefix>` (size capped at the manifest's listed size). Same rules: https only, host allowlist `postapad.isaack.dev`, redirects refused, `User-Agent: Postapad-desktop`, no cookies, 10 s timeout for the check and 30 s per file, limited retries. It happens only on Help > Check for updates or the opted-in start check; never otherwise. A loopback feed (`POSTAPAD_WEB_FEED`) is honoured only by an unpackaged app.
- Defence in depth on the default session (`webRequest.onBeforeRequest`): first, let through the fetches and sockets of the page's net frame (`/plugin-net.html`) to the origins the page declared for its plugins at load (`pp:plugins:declare-net`) or was granted since (`pp:plugins:request-net`; section 17). Otherwise a WebSocket (`wss:`, or `ws:` to `localhost`/`127.0.0.1` for a local development relay) passes only when the requesting frame (`details.frame`) is one of the app's own documents: a top frame showing the app page (`app://postapad/`, path `/`), whose CSP and connect lock narrow it to the relays the user enabled. One from an embed player or a plugin's `srcdoc` frame (neither is under the page's CSP), from a worker, or from a frame main can no longer read is cancelled; the referrer is not trusted for this. Cancel every other request whose scheme is not `app`, `blob`, `data`, `devtools`, or `https`; cancel `https` requests whose `resourceType` is `mainFrame`, `app` top-frame requests for any path but `/` and `app` subframe documents, and `https` requests started by an `app://postapad` frame that are not frame loads of an embed origin. Requests made inside an embed frame (the player's own resources) are allowed only while embeds are enabled.
- Spell checking: Windows uses the system spell checker (no download). On every platform the session's dictionary download URL is set to an unreachable loopback address (`http://127.0.0.1:9/`), so a dictionary can never be fetched. On other platforms Hunspell dictionaries would be downloaded from a Google CDN (unverified for the current Electron version); there spellcheck stays off until a test proves no request is made.
- Electron e2e records every `webRequest` and fails on any URL that is not `app://postapad`, `blob:` or `data:` in the default configuration.
- Plugin packages from a URL (section 17) are the one download main makes for the page: only after the user's yes in an OS dialog, with main's own fetch (no cookies), https only, at most 11 MiB.
- **Listening sockets.** By default the app listens on nothing. The one exception is remote access (section 18), off by default and turned on per vault by the user: the storage engine then listens on one TCP port (loopback unless the user chose otherwise and confirmed it in an OS dialog). Neither the CSP nor the request filter changes for it: the desktop page never connects to its own server, it manages it over IPC.

### 13.1 GitHub (git backup, opt-in)

The renderer never holds the token and never builds a GitHub URL. Main (`apps/electron/src/main/github/`) does:

- **Token at rest** (`token-store.ts`): per vault id in userData `git-auth.json`, the token encrypted with `safeStorage.encryptString` (DPAPI / Keychain / libsecret) and stored as base64 next to the repository target. When `safeStorage.isEncryptionAvailable()` is false, or the user chose not to remember it, the token lives in main's memory for the session only (`sessionOnly: true`). It never appears in an IPC reply, the log, a crash report, a URL or a settings export.
- **Sync state** (`state-store.ts`, `atomic-write.ts`): per vault id two JSON files in userData `git-state/`: `<vault id>.json` (the `SyncState` and the blob id cache) and `<vault id>.base.json` (the base index of the last synced commit, which can be large and is rewritten only for a new base). No secret; the token stays in `git-auth.json`. The page reaches them only through `github.syncState`; main keeps the parsed copy, runs calls one after another (a queue, no timers) and is the only writer. Every write is asynchronous: temp file, `fsync`, then rename, so a crash leaves the old or the new file and never stalls the windows. The base index is written before the state that points at it; a new base index prunes the blob id cache to ids the index still lists. A corrupt or unknown file reads as empty (the next sync starts from no base). `vault.forget` and `clear` delete both files.
- **Test seam** (`dev-origin.ts`): an unpackaged app sends the requests that passed the pinned fetch to the loopback http origin in `POSTAPAD_GITHUB_API` instead of `https://api.github.com` (only a loopback origin with a port is accepted; a packaged app never reads it).
- **Pinned fetch** (`pinned-fetch.ts`): the only HTTP path to GitHub. It refuses any URL that is not `https://api.github.com/repos/{owner}/{name}` of the connected repository or one of the Git Data routes below it with its method (`GET` repo; `GET git/ref(s)/heads/{branch}`, `GET branches/{branch}`, `PATCH git/refs/heads/{branch}`, `POST git/refs`; `GET`/`POST` `git/commits`, `git/trees`, `git/blobs`; `GET compare/{sha}...{sha}` with `per_page` only; `GET commits` with `path`, `sha`, `per_page`, `page` only); a branch in a path or `sha` query must be the pinned branch. It drops every caller header except `Accept`, `Content-Type` and `X-GitHub-Api-Version`, sets `Authorization: Bearer` itself, never follows a redirect (`redirect: "manual"`), caps the body at 128 MiB and every request at 5 min. It uses main's own `fetch`, so the page CSP stays `connect-src 'self'`.
- **Operation allowlist** (`ops.ts`): `github.request` accepts only the `RepoTransport` method names, each with an exact argument check; the repository is the one stored with the vault, never an argument.
- **Errors** are `DesktopGitReply` values with a `GitSyncErrorInfo` code; messages are fixed English strings with token-shaped text masked. The log gets the event, op and code only.

## 14. Packaging and fuses

- electron-builder, NSIS x64, per-user install (no admin), `--publish never` in every build job.
- macOS `Info.plist` carries `NSCameraUsageDescription` (`mac.extendInfo` in `electron-builder.yml`, English) so the system camera prompt can appear when the user scans a pairing QR code. Windows and Linux need no entry.
- `extraResources`: `postapad.exe` (the Rust binary, release build, `--locked`). Embedded web files live inside the app archive (`web/`).
- Fuses: `electronFuses` in `apps/electron/electron-builder.yml`, flipped by electron-builder (through `@electron/fuses`) right after packing. Every fuse of the V1 wire is set explicitly:

  | Fuse | Value | Reason |
  | --- | --- | --- |
  | `runAsNode` | off | `ELECTRON_RUN_AS_NODE=1 Postapad.exe` would otherwise be a signed-looking Node interpreter. Main never forks Node (the sidecar is a Rust binary). |
  | `enableNodeOptionsEnvironmentVariable` | off | `NODE_OPTIONS` / `NODE_EXTRA_CA_CERTS` could inject code (`--require`) or trust another CA. |
  | `enableNodeCliInspectArguments` | off | `--inspect` and `SIGUSR1` would open a debugger on main. |
  | `enableCookieEncryption` | on | Cookies on disk encrypted with the OS key (the app sets none; on for defence in depth, one-way). |
  | `onlyLoadAppFromAsar` | on | Main code is loaded only from `app.asar`, not from a planted `app/` folder next to it. |
  | `enableEmbeddedAsarIntegrityValidation` | on | `app.asar` is checked against the hash in the executable (Windows and macOS; verify with `npx @electron/fuses read` per release). |
  | `grantFileProtocolExtraPrivileges` | off | `file://` gets no extra powers; the app is served from `app://` only. |
  | `loadBrowserProcessSpecificV8Snapshot` | off | No separate browser-process snapshot is shipped; the default is kept. |
- Unsigned builds are allowed for development and CI; release notes say so and describe SmartScreen's "Run anyway".
- The installer and uninstaller never touch the vault folder or userData.

## 15. Updates (summary)

Two independent lines: the installer (the shell) and the app content (the web layer).

### 15.1 Installer updates

- Check (`apps/electron/src/main/update/`): main asks the GitHub Releases list of the app's repository only when the user clicks Help > Check for updates, or at start-up when the user turned on Settings > Updates > "Check for updates on start" (off by default; once per window session). The answer is schema-checked (fail closed on any malformed entry), drafts, pre-releases and tags other than `v<semver>` are skipped, and only a version strictly newer than the running app is offered (no downgrade). No releases (empty list or 404) is "up to date".
- No in-app installer download or install: "Download installer" opens the Release page in the default browser; its address is built from the validated tag, never taken from the response. `update.install` rejects as unsupported.
- Unpacked/dev builds without a test feed report `disabled` and make no request.
- Version seams: `SHELL_API` (this preload interface), `MIN_SHELL` (the lowest `SHELL_API` a web build needs; the web app checks this, not `SHELL_API`), `sidecarApi` (storage protocol). Version numbers live in `index.html` meta and the package manifest only, never inside bundled web JavaScript.

### 15.2 App content updates (signed web layer)

- Source: the same bytes the PWA serves from `https://postapad.isaack.dev`. `release.json` (schema 2) lists every file with SHA-256 and size, plus `minShell`, `shellApi` and `cspSha256`. `release.json.sig` is an ed25519 signature over the exact bytes of `release.json`, made by the `sign-web` CI job. No signature file means no update (reported as up to date).
- Trust: the shell embeds up to two public keys (`apps/electron/web-keys.json`: active and standby) and accepts a manifest if any verifies. Verification happens before parsing and fails closed. Every file is checked against the signed SHA-256 and size.
- Offer rule: only a version strictly newer than the highest of the running layer, the embedded layer and a stored version floor (the floor never decreases). A version that failed to start is never offered again. A layer whose `minShell` is above this shell's `SHELL_API`, whose `cspSha256` differs from the shell's CSP, or that lists a file type the shell cannot serve is shown as "needs a newer desktop app" and is never downloaded.
- Store: `userData/web-layer/` holds blobs named by SHA-256, the signed manifests and `state.json`, written only by one serial queue in main. Finished files survive cancel, crash and restart. At most three releases are kept (active, previous, an unfinished newer one). The vault and its data are never touched.
- User control: the update dialog has an "App content" section. Check, Download and Reload are separate user actions; nothing downloads on its own. Reload asks every app window to flush its notes first (`pp:web:prepare` then `prepared`) and only then switches the pointer and reloads all windows. "Reload anyway" is offered if a window does not answer.
- Boot watchdog: only while a newly downloaded layer has not yet started once. The page reports `booted` right after the app shell renders, or `bootFailed` from the start-failure screen. Also failing: renderer gone, load failure, a corrupt file, or no `booted` within 30 s (`POSTAPAD_BOOT_TIMEOUT_MS` shortens this in unpackaged test runs only). Then the layer is marked failed, the previous layer (or the embedded one) is restored through the same flush handshake, and the dialog shows a notice once. The embedded layer is never watched.
- Contract: `window.postapadDesktop.webLayer` is optional (older shells lack it). Channels: `pp:web:state`, `pp:web:download`, `pp:web:cancel`, `pp:web:apply`, `pp:web:apply-anyway`, `pp:web:prepared`, `pp:web:booted`, `pp:web:boot-failed`, `pp:web:changed`, `pp:web:prepare`; all behind the same sender check as every channel.
- Test keys exist only for tests and are honoured only by an unpackaged app started with `POSTAPAD_WEB_TEST_KEYS=1`; a unit test asserts none is in the production key list.

## 16. Security test checklist

Unit (vitest, no Electron):

- [ ] Routing table of section 3.4, including every 400/404 case and MIME types.
- [ ] CSP header equals `cspHeader()` from `apps/web/csp.ts` (imported, not copied) and contains `frame-ancestors 'none'`.
- [ ] Window-open policy table (section 5.2) as a pure function: app note/attachment URLs allowed; `http/https/mailto` → external; `file:`, `javascript:`, `data:`, `blob:`, `app://postapad/other`, `app://evil/` denied.
- [ ] `openExternal` validator: accepts `https://example.com`, `mailto:a@b`; rejects `file:///C:/`, `javascript:alert(1)`, `https://user:pw@host/`, `ms-settings:`, an 8 KiB+1 string, non-strings.
- [ ] Sender check: wrong URL, subframe sender, unknown window → rejected, on every channel (`ipc.test.ts`).
- [ ] IPC table of section 7 equals the registered channels and `CHANNEL_KINDS`; every channel refuses malformed arguments and extra arguments with no effect (`ipc.test.ts`).
- [ ] `backend.request` validation: unknown method, `$hello`/`$locate` from a renderer, extra keys, non-integer id, duplicate in-flight id, oversize text, `group: "C:\\x"`, `group: "/etc"`, `group: "a/../b"`, `name: "..\\x"`, `name` with NUL → error frame, nothing written to stdin.
- [ ] `saveFile` name rules; `files.onOpen` argument filter (switch arguments, non-`.md`, directories, links, missing files, > 16 MiB).
- [ ] Window-state sanitizer (off-screen, absurd sizes, corrupt JSON).
- [ ] Log redaction: a fake log record containing a vault path, home path, a note title and an API-key-shaped string is written without them.
- [ ] Web layer: signature accepted with either embedded key; rejected for a stranger key, a changed byte, a wrong algorithm, an empty key list; no test key in `web-keys.json`.
- [ ] Web layer offer rule: downgrade, same version and failed ids refused; `minShell`, CSP-hash and unknown-extension manifests become "needs a newer desktop app" and download nothing.
- [ ] Web layer store: hash or size mismatch aborts, cancel keeps finished files, restart resumes, a corrupt stored file falls back to the embedded layer, garbage collection keeps the active, previous and unfinished newer layers.
- [ ] Reload coordinator (all windows prepared, a destroyed window counts, stale token ignored, apply anyway) and watchdog (booted clears, `bootFailed` immediate, timer fires, late `booted` ignored) with a fake clock.
- [ ] Remote access (`sidecar/remote-access.test.ts`): bind choice to address (loopback, all interfaces, Tailscale address, none), the question only for `lan`/`tailscale`, a no or a missing Tailscale address starts nothing, a success is remembered and started again when the vault opens, admin calls checked (method list, plain object, size); the host repeats `$serve start` after a crash restart, not after a stop.
- [ ] Main ↔ sidecar with a fake sidecar (Node script speaking NDJSON): frames reach the right window in order; events before responses; renumbered ids map back; crash → `outcome-unknown` errors, `link down`, backoff restart, `link up`, connections re-opened; exit codes 2/3/4 not restarted; oversize stdout line → treated as crash.

Electron e2e (Playwright `_electron`, per-test temp userData and vault, CSP/console fixture):

- [ ] Boots the embedded web build on `app://postapad/` with zero CSP violations and zero console errors.
- [ ] `window.require`, `process`, `ipcRenderer` are undefined in the page; `postapadDesktop` is frozen and has exactly the members of section 6.
- [ ] Traversal URLs fetched from the page (`/%2e%2e/…`, `/a%5cb`) fail; `/sw.js` is 404.
- [ ] A note link to `https://example.com` calls the stubbed `shell.openExternal` and does not navigate; `location.href = "https://example.com"` is blocked; `window.open("file:///C:/Windows")` returns null.
- [ ] Permission requests (`getUserMedia` with audio, `Notification.requestPermission`, geolocation) are denied; video-only `getUserMedia` is allowed for the app origin; clipboard write works.
- [ ] No request to any URL other than `app://postapad`, `blob:`, `data:` during a scripted session in the default configuration.
- [ ] App content update against a fake signed host: no request at start; check shows the exact download size; Download then Reload switches to the new version with typed text saved and survives a restart; bad signature, tampered file and a downgrade change nothing; a layer that does not boot is rolled back and not offered again; a stored file edited on disk falls back at the next start; `minShell` too high shows "needs a newer desktop app".
- [ ] Note windows open on `app://postapad/?view=note…` with the same preferences (checked through `webContents.getLastWebPreferences()`).
- [ ] Second launch with a `.md` path focuses the first window and delivers `OpenedFile`; the renderer never receives an absolute path.
- [ ] Sidecar killed mid-edit: banner appears, text kept, sidecar restarts, the edit saves.
- [ ] Plugins (`plugins.spec.ts`): `--safe-mode` starts with the plugin runtime off and the safe-mode banner, and "Restart normally" leaves it; a plugin granted a loopback origin reaches it at once, with no reload, and removing it stops the socket; an undeclared origin and a page `fetch` from another window stay blocked; a plugin frame that navigates itself is refused and stopped; `plugins.downloadFromUrl` asks first, returns the exact bytes, refuses a cancelled question, a non-https URL and a package over the cap.
- [ ] Remote access (`remote-access.spec.ts`, engine built with `--features server`): a browser context joins the desktop's loopback server with an invite, opens the vault through the remote backend, and an edit on either side reaches the other.
- [ ] Packaged build (manual, release checklist): fuses read back with `npx @electron/fuses read`; `ELECTRON_RUN_AS_NODE=1 Postapad.exe` does not run Node; `--inspect` is ignored; uninstall leaves the vault and userData.

## 17. Plugins

Plugins run in the same web build and the same sandbox as on the web ([PLUGINS.md](PLUGINS.md) section 7). The shell adds four things (`apps/electron/src/main/plugins.ts`, pure and unit-tested; wiring in `index.ts` and `ipc.ts`):

- **No bridge in plugin frames.** The preload is attached to the top frame only (`nodeIntegrationInSubFrames: false`), and every IPC handler refuses a subframe sender (section 7), so a plugin frame never reaches `postapadDesktop`.
- **Frame navigation.** A plugin frame is an `<iframe sandbox="allow-scripts" srcdoc>`; its document inherits the response header policy (section 4), which admits the boot script by hash and `blob:` scripts for it, so no per-path policy and no extra file is served. `frame-ancestors 'none'` does not apply to a `srcdoc` document. Main allows a subframe to navigate only to `about:srcdoc` or an embed origin (section 5.1), so a plugin that navigates its own frame gets nowhere; the web app also removes the frame and marks the plugin stopped. Chromium does not report a frame's own move to `about:blank` to `will-frame-navigate`: the new empty document keeps the frame's opaque origin, sandbox flags and policy, and the plugin's script dies with the navigation, so nothing runs in it. It still has no bridge (every IPC handler refuses a subframe sender, section 7), cannot open a socket (the request filter, section 13, accepts only the top frame's page) and cannot load an `app:` document. The page-side guard is therefore the rule that ends it: any extra `load` event of a plugin frame removes the frame and stops the plugin (e2e `plugins.spec.ts`, "navigates itself to about:blank").
- **Network grants.** Plugin requests are made by the page's net frame, a hidden same-origin document at `/plugin-net.html` with no script and its own response header, whose policy lists exactly the origins granted to enabled plugins. The web app keeps those origins in a startup memory (`postapad:plugin-net` in localStorage) and declares the same list once at start (`plugins.declareNet`, none in safe mode); main accepts that only from the main window and only from the frame that sent the page's `pp:boot`. A grant made while the app runs asks main (`plugins.requestNet`): main shows an OS dialog that names the exact origin, plugin and purpose, and only a yes adds it to the declared list. The page cannot answer that dialog. Removing a grant narrows the list at once (`plugins.narrowNet`). Shells older than API 11 have no such dialog and keep the old behaviour: a new grant needs a reload. A plugin request therefore passes three checks: the broker (plugin manifest and the user's grant), the net frame's own policy, and main's filter. Brokered requests wait for the declaration, and any dialog answer, to reach main, so their order is explicit, never a matter of timing.
- **Safe mode.** `--safe-mode` on the command line makes main open the app page as `app://postapad/?safe-mode=1`, the web app's own safe-mode address: the page takes the plugin sources out of its policy before any plugin frame can exist and shows the banner. "Restart normally" loads the page without the query; a reload keeps it. Main never passes argv to a page. A second launch with the flag while the app runs is ignored (it only focuses the first window).
- **Install from a URL.** `plugins.downloadFromUrl(url)` (section 7): the user confirms in an OS dialog that names the address, then main downloads with its own fetch (no session, so no cookies or saved sign-ins), https only (an unpackaged test run also takes a loopback http server), redirects followed by hand and checked again, only a 200 answer, at most 11 MiB (the 10 MiB bundle limit plus room for the manifest, licence, signature and zip headers), 60 s in all. The bytes go back to the page, which checks them exactly like a picked file and shows its own install confirmation (name, publisher, signature, permissions, network origins). Main installs nothing and keeps no copy. Automated runs answer the question from `POSTAPAD_TEST_CONFIRM` (`ok`/`cancel`, unpackaged only) and record it in `test-confirm.jsonl`.

## 18. Remote access (embedded server)

The desktop app can let the user's other devices open the vault it has open, through the same server endpoint as the self-hosted server ([SERVER.md](SERVER.md)). It is off by default and turned on per vault in Settings > Remote access (main window only; hidden on the web and on shells before `SHELL_API` 10).

- **Where it runs.** Inside the vault's storage engine (the sidecar), as the `$serve` host method ([SIDECAR.md](SIDECAR.md) section 7.3), built in with the CLI's `server` feature. There is no second process and no second writer: the server's vault thread hands every request to the sidecar's one writer thread, so desktop windows and remote devices edit the same files through the same engine, and the folder's lock still keeps any other process out. A remote device's change reaches the desktop windows as an event like any change made outside the window (cause `DIRECT_CONN`); a change made in a desktop window or on disk reaches the remote devices and the live notes they have open.
- **What listens.** Nothing until the user turns it on. Then one TCP port (`DEFAULT_REMOTE_PORT` 8787, any 1024–65535) on the address main chooses from the user's choice, never from the page: `loopback` → `127.0.0.1` (the default), `tailscale` → this computer's Tailscale address (100.64.0.0/10 or fd7a:115c:a1e0::/48; refused with `no-tailscale` when there is none), `lan` → all interfaces (`0.0.0.0`). The engine refuses any other address itself (loopback, unspecified or Tailscale only). The port serves exactly the routes of SERVER.md section 1: `/v1/info` (public key and fingerprint) and the encrypted session (`/v1/ws`); every device is a member with its own key or comes with an invite code.
- **Asking first.** Before a `lan` or `tailscale` bind main shows an OS dialog (never the page's modal: a yes opens a port) that says who can reach the port and that devices other than this computer need HTTPS in front of it. No means `declined` and nothing listens. The choice is remembered per vault in `userData/remote-access.json` (`{vaultId: {enabled, config}}`); when that vault opens again, or the engine restarts after a crash, main starts the server with the same choice without asking again, and never with a wider one. Turning it off is remembered too.
- **Data folder.** `userData/remote-access/<vault id>`: the server's private key, the invite MAC key, members, invites and the saved live-note state. It is never inside the vault (a vault folder is often synced or shared, and the folder holds a private key), and it is kept when remote access is turned off, so devices that joined keep working when it is turned on again and the fingerprint stays the same. Nothing in it or in the vault is deleted by stopping.
- **Administration: the local path, not an owner device.** The desktop user manages invites and members through `remoteAccess.admin` → `$serve admin`, which runs the server's owner methods (SERVER.md section 5.4) in the engine directly, over stdio. It never goes over the network, there is no owner device key that could be copied, and nothing else on the computer can use it (only main holds the engine's stdin). The desktop user is the vault's only owner: invites are for editors or viewers, and the engine refuses to create an owner invite or give a member the owner role.
- **Stopping never loses an edit.** `stop` (and closing the app or switching vaults) ends the listener and every session, then writes the server's pending live-note text through the writer before it reports back; the sidecar only closes its writer after that.
- **Through the relay, for paired devices.** A device paired with this computer can also reach the vault over the relay, with no port opened. The page authenticates the device's key against the pairing record and carries its session messages over `remoteAccess.peer` (`open`, `send`, `poll`, `close`); the engine applies the device's membership and role exactly as for a network session. Only the main window may call it, and the server need not be listening on a port for this path.
- **Address for devices.** The page shows the listen address and the fingerprint. For Tailscale the settings show the `tailscale serve --bg <port>` command, which gives an `https://<machine>.<tailnet>.ts.net` address in front of a loopback-only server. No address is built into the app.
- **CSP and request filter: unchanged.** The desktop page never connects to its own server; it manages it over IPC, and a remote device connects with its own copy of the app.
