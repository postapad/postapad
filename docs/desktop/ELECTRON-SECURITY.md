# Postapad desktop shell security

Status: version 1, draft until the first desktop release.
Audience: implementers of `apps/electron` (main process, preload, routing, packaging) and of the web build's desktop bridge.

The desktop app is a thin Electron shell around **the same web build** as the PWA. The renderer is untrusted by design: it renders user notes and imported files, so every power it gets goes through a narrow, typed preload API that main validates again. Main owns everything with authority: windows, file system paths, native dialogs, the storage sidecar ([SIDECAR-PROTOCOL.md](SIDECAR-PROTOCOL.md)), updates and logs.

Rules in one paragraph: context isolation, sandbox and no Node in every renderer; one privileged origin `app://postapad` served from files inside the app package; the web CSP sent as a header; no navigation away from the app and no new windows except the app's own; every permission denied except clipboard write and fullscreen; a fixed set of IPC channels whose arguments main re-checks; file system paths never cross into the renderer; no network request unless the user turns a feature on.

Contents: 1 Startup · 2 Windows · 3 `app://` origin and routing · 4 CSP · 5 Navigation, windows, permissions, downloads · 6 Preload API · 7 IPC validation · 8 Main ↔ sidecar · 9 Vaults · 10 Single instance and file associations · 11 Window state · 12 Logs · 13 Network · 14 Packaging and fuses · 15 Updates · 16 Security test checklist

## 1. Startup (main, before and at `ready`)

Order matters; everything in this list runs before `app.whenReady()` unless marked.

1. **Identity** (permanent once released; changing any of them loses user data or breaks in-place upgrades): app id `dev.isaack.postapad` (electron-builder `appId`, Windows `setAppUserModelId`), product name `Postapad`, userData folder pinned with `app.setPath("userData", join(app.getPath("appData"), "Postapad"))`. Tests override userData only when `!app.isPackaged`.
2. **Single-instance lock** (section 10). If not acquired, quit immediately.
3. `app.enableSandbox()` (every renderer sandboxed, including any created by a library).
4. `protocol.registerSchemesAsPrivileged([{ scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, codeCache: true } }])`. Not granted: `allowServiceWorkers`, `bypassCSP`, `corsEnabled` (not needed for same-origin loads; add only with a test that needs it).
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

- The web build (`apps/web/dist`, the same bytes CI builds for the PWA) is copied at package time into the app archive under `web/`, together with `web/files.json`: a list of every served path with its SHA-256, written by the build step.
- Not copied/served: `sw.js` (no service worker in the desktop app), `CNAME`, source maps, anything not in `files.json`.
- The handler serves only paths listed in `files.json`, read from the archive. It never reads from the vault, userData or any path derived from the request beyond the listed name.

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
- `cspHeader()` = the meta policy plus header-only directives (`frame-ancestors 'none'`). The `index.html` `<meta>` policy also applies; the browser enforces both (the intersection).
- The opt-in video embeds keep their mechanics: `frame-src` lists the embed origins, and while embeds are off the web app adds a second `frame-src 'none'` policy at start. Turning embeds on takes effect after a reload, as on the web.
- `connect-src 'self'` means the renderer cannot reach the network; desktop features that need network (update check) run in main.
- Electron e2e reuses the web fixture that fails a test on any CSP violation or console error.

## 5. Navigation, windows, permissions, downloads

Installed for every web contents in the global `web-contents-created` handler.

### 5.1 Navigation

- `will-navigate`, `will-redirect` (top frame): allow only URLs that resolve (section 3.2) to `app://postapad`; everything else `preventDefault()` and log `navigation-blocked` (scheme only, not the URL). A blocked navigation is **not** turned into `openExternal`: the web app opens links itself through the bridge, so any other navigation attempt is a bug or an attack.
- `will-frame-navigate` (subframes, Electron versions that have it): allow `app://postapad` and `https:` URLs on the embed origins of `apps/web/csp.ts` (`EMBED_FRAME_ORIGINS`) only; the CSP already blocks other frames, this is a second layer.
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

- `session.setPermissionRequestHandler` and `setPermissionCheckHandler`: allow `clipboard-sanitized-write` for `app://postapad`; allow `fullscreen` for `app://postapad` and the embed origins; deny everything else (media, geolocation, notifications, midi, pointerLock, openExternal, idle-detection, storage-access, window-management, display-capture, `clipboard-read`, …).
- `setDevicePermissionHandler` → `false`; `select-hid-device`, `select-serial-port`, `select-usb-device`, `select-bluetooth-device` → cancel; `setDisplayMediaRequestHandler` not set (denied).
- `login` (HTTP auth) → cancel. `certificate-error` keeps Electron's default (reject).

### 5.4 Downloads

`session.on("will-download")`: allow only items whose URL is `blob:app://postapad/…` or a `data:` URL started by an `app://postapad` page (the web app's existing "save file" paths); show the native save dialog (`item.setSaveDialogOptions` with the suggested file name, default folder Documents). Everything else: `item.cancel()`. The web app prefers `saveFile` (section 6) where it knows it runs on desktop.

## 6. Preload API

`window.postapadDesktop`, exposed with `contextBridge.exposeInMainWorld`. Types in `packages/core/src/platform/desktop-api.ts` (types only, no DOM/Node/Electron imports). The web app reaches it only through its platform bridge (`apps/web/src/platform/electron.ts`), never by importing Electron.

Preload rules:

- No `ipcRenderer`, `ipcRenderer.on`, generic `send`/`invoke`, Node module or Electron object is exposed. Each member calls one fixed channel (`pp:<name>`).
- Arguments are copied into fresh plain values before sending (`String(x)`, `Number(x)`, explicit object literals), so a page cannot pass getters or prototypes.
- Listener members (`onFrame`, `onChanged`, …) register one internal `ipcRenderer.on` per channel and fan out to page callbacks; the callback receives only the payload (never the IPC event). They return an unsubscribe function.
- The exposed object is frozen.

```ts
// packages/core/src/platform/desktop-api.ts — types only.
// core must not depend on packages/sidecar-client, so the wire types are type parameters here. The web app's
// electron platform uses PostapadDesktop<SidecarFrame | HostFrame, HelloResult> from the sidecar client's protocol.ts.

export const DESKTOP_GLOBAL = "postapadDesktop";
/** Increases whenever this interface gains or changes a member. The web app feature-detects by it. */
export const SHELL_API = 3;

export type Unsubscribe = () => void;

export interface DesktopInfo {
  readonly shell: string;        // shell version
  readonly web: string;          // embedded web build version (from its index.html meta)
  readonly sidecar: string | null;
  readonly sidecarApi: number | null;
  readonly electron: string;
  readonly os: "windows" | "macos" | "linux";
  readonly arch: string;
}

/** A vault as the renderer sees it: never a path. */
export interface VaultRef {
  readonly id: string;           // main's recent-list entry id (opaque)
  readonly name: string;         // folder name only
  readonly available: boolean;   // the folder exists right now
}

export interface BackendSession<Hello = unknown> {
  readonly conn: number;         // this window's connection; events with cause === conn are "local"
  readonly epoch: number;        // sidecar process generation
  readonly hello: Hello;
}

/** What the renderer sends; main assigns `conn` and its own wire id. */
export interface BackendRequest {
  readonly id: number;           // renderer-chosen, unique among this window's in-flight requests
  readonly method: string;
  readonly params: unknown;
}

export type OpenedFile =
  | { readonly kind: "note"; readonly noteId: string }                       // a file of the open vault
  | { readonly kind: "external"; readonly name: string; readonly text: string } // outside the vault: offer import
  | { readonly kind: "unreadable"; readonly name: string; readonly reason: "too-large" | "not-utf8" | "io" };

export type UpdateState =
  | { readonly state: "idle" | "disabled" | "checking" | "none" }
  | { readonly state: "available"; readonly version: string; readonly notes: string; readonly notesUrl: string }
  | { readonly state: "downloading"; readonly percent: number }
  | { readonly state: "ready"; readonly version: string }
  | { readonly state: "error"; readonly message: string; readonly releasesUrl: string };

export interface PostapadDesktop<Frame = unknown, Hello = unknown> {
  readonly shellApi: number;
  readonly os: "windows" | "macos" | "linux";
  info(): Promise<DesktopInfo>;

  readonly vault: {
    current(): Promise<VaultRef | null>;
    recent(): Promise<VaultRef[]>;
    /** Native folder dialog. `null` when cancelled. Switches every window to the chosen vault. */
    choose(): Promise<VaultRef | null>;
    /** Creates (if needed) and opens Documents\Postapad. */
    openDefault(): Promise<VaultRef>;
    /** Switches to a recent vault. */
    open(vaultId: string): Promise<VaultRef>;
    /** Removes a vault from the recent list; never touches its files. */
    forget(vaultId: string): Promise<void>;
    /** Shows the vault folder, or a note's file, in Explorer. */
    reveal(noteId?: string): Promise<void>;
    onChanged(cb: (vault: VaultRef | null) => void): Unsubscribe;
    /** While a vault is being opened: `done` of `total` files are accounted for. Only large opens report. */
    onOpening(cb: (progress: { done: number; total: number }) => void): Unsubscribe;
  };

  readonly backend: {
    /** Opens (or re-opens) this window's connection to the current vault's sidecar. */
    open(): Promise<BackendSession<Hello>>;
    /** Fire-and-forget; the response arrives through onFrame on the same ordered channel as events. */
    request(req: BackendRequest): void;
    onFrame(cb: (frame: Frame) => void): Unsubscribe;
    close(): Promise<void>;
  };

  /** The window the page is in. */
  readonly window: {
    setAlwaysOnTop(on: boolean): Promise<boolean>;  // pp:window:always-on-top, boolean only; level "floating"
    isAlwaysOnTop(): Promise<boolean>;
    focus(): Promise<void>;                          // pp:window:focus, no arguments; restores and focuses the sender's own window
    setTitleBarColor(color: string): Promise<void>; // `#rrggbb` only; a no-op without the Windows overlay
  };

  /** Opens http(s)/mailto URLs in the default app. Resolves false when refused. */
  openExternal(url: string): Promise<boolean>;

  /** Native save dialog, then writes the bytes. */
  saveFile(opts: { suggestedName: string; bytes: Uint8Array; kind: "zip" | "md" | "pdf" | "json" }): Promise<"saved" | "cancelled">;

  readonly files: {
    /** Files the OS asked the app to open (.md open-with). Also delivers files queued before the page was ready. */
    onOpen(cb: (files: OpenedFile[]) => void): Unsubscribe;
  };

  readonly update: {
    check(): Promise<void>;
    download(): Promise<void>;
    install(): Promise<void>;
    onState(cb: (state: UpdateState) => void): Unsubscribe;
  };
}
```

`shellApi`, `os` are constants read once by the preload with a single synchronous call at load (`sendSync("pp:boot")`), so the page can pick its platform before the first render.

## 7. IPC validation in main

Every handler first checks the **sender**: `event.senderFrame` must be the top frame of a `BrowserWindow` main created (`senderFrame === event.sender.mainFrame`, window in main's registry), and its URL must parse to origin `app://postapad`. Otherwise: drop, log `ipc-rejected` with the channel name.

Argument rules below are enforced with explicit checks (no `as` casts); a failure rejects the promise (`invoke` channels) or answers with an error frame (`pp:sc:req`), and logs the channel and rule name only.

| Member | Channel (type) | Argument checks | Main does |
| --- | --- | --- | --- |
| `shellApi`, `os` | `pp:boot` (sync, once) | none | constants |
| `info()` | `pp:info` (invoke) | none | versions; sidecar fields from the last `$hello` |
| `vault.current/recent()` | `pp:vault:current`, `pp:vault:recent` | none | from userData `vaults.json` |
| `vault.choose()` | `pp:vault:choose` | none | native folder dialog (parent: sender's window); validate the chosen folder (section 9) |
| `vault.openDefault()` | `pp:vault:default` | none | `Documents\Postapad` |
| `vault.open(id)` / `forget(id)` | `pp:vault:open`, `pp:vault:forget` | string, 1–64 chars, `[A-Za-z0-9_-]`, present in the recent list | switch / remove entry |
| `vault.reveal(noteId?)` | `pp:vault:reveal` | absent, or ULID (26 chars Crockford base32, any case) | `$locate` → join with the root main holds → confinement check → `shell.showItemInFolder`; without id: `shell.openPath(root)` |
| `backend.open()` | `pp:sc:open` | none | close this window's previous connection, `$open` a new conn, return `{conn, epoch, hello}` |
| `backend.request(req)` | `pp:sc:req` (send) | plain object with exactly `id`, `method`, `params`; `id` safe integer ≥ 1, not in flight for this window; `method` in `RENDERER_METHODS` (never `$…`); `params` passes `validateParams` (below); serialized frame ≤ `maxFrameBytes`; in-flight count < `maxInFlightPerConn` (`busy`) | renumber to a main-unique wire id, set `conn`, write to sidecar stdin |
| `backend.onFrame(cb)` | `pp:sc:frame` (main → renderer) | — | section 8 |
| `backend.close()` | `pp:sc:close` | none | `$close` this window's conn |
| `openExternal(url)` | `pp:open-external` | string ≤ 8 KiB; `new URL` parses; protocol `http:`, `https:` or `mailto:`; no username/password; for http(s) a non-empty host | `shell.openExternal(url)`; returns `true`/`false` |
| `saveFile(opts)` | `pp:save-file` | `suggestedName`: string 1–200 chars, no `/ \ : * ? " < > |`, no control characters, not `.`/`..`; `bytes`: `Uint8Array` ≤ 512 MiB; `kind` in the list | native save dialog (filters by `kind`); write to a temp file next to the target, then rename; never writes without the dialog |
| `files.onOpen(cb)` | `pp:files:open` (main → renderer) | — | section 10 |
| `update.*` | `pp:update:check|download|install`, `pp:update:state` | none | section 15 |
| `window.setAlwaysOnTop(on)` | `pp:window:always-on-top` | exactly one `boolean` | the sender's own window, level `floating`; returns the resulting state |
| `window.isAlwaysOnTop()` | `pp:window:is-always-on-top` | none | the sender's own window state |
| `window.focus()` | `pp:window:focus` | none | the sender's own window: restore if minimised, show, focus (a window asked by another window of the app to come forward) |
| `window.setTitleBarColor(c)` | `pp:window:title-bar` | string `#rrggbb` | Windows only: `setTitleBarOverlay` on the sender's own window; otherwise a no-op |

`validateParams` (from `packages/sidecar-client/src/protocol.ts`, the same table the client is typed by) checks per method: exactly the allowed keys; types; ids are ULIDs; `expectedRev` strings ≤ 64 chars; `text` strings ≤ `maxNoteBytes` UTF-8 bytes; `bytes` base64 strings whose decoded size ≤ `maxBlobBytes`; arrays ≤ `maxReadMany`/`maxBatchItems`; `chunkSize` integer 1–1000; `retention` numbers finite and non-negative; vault file `name` on the allowlist. **Path-like strings** (`group`, `from`, `to`, `path`, attachment `name`) are rejected when they contain `\`, `:`, NUL or a control character, start with `/`, or contain a `.` or `..` segment. The sidecar enforces the full rules again (SIDECAR-PROTOCOL.md section 12); main's check is a cheap first fence so an absolute path never even reaches the sidecar.

## 8. Main ↔ sidecar

Lifecycle details are in SIDECAR-PROTOCOL.md sections 2, 5, 9 and 10. Main's side:

- **Spawn**: `child_process.spawn(bin, ["sidecar", "--vault", root, "--create"?], { shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"], cwd: process.resourcesPath, env: minimalEnv })`. `bin` = `join(process.resourcesPath, "postapad.exe")` when packaged; the cargo `target/` path only when `!app.isPackaged`. `minimalEnv` contains only `SystemRoot`, `TEMP`/`TMP` and `PATH` (Windows) or `PATH`/`TMPDIR` (others); no user-controlled variables.
- **Handshake**: `$hello` with `accept = {min: 1, max: 1}`; mismatch → close stdin, send `link down` with reason, show "the app's storage engine does not match; reinstall". Then `$open` each window's connection.
- **Connections**: one per window (`webContents`). Opened by `backend.open()`; closed on `backend.close()`, on main-frame navigation or reload of that window (`did-start-navigation` with `isMainFrame`), on `render-process-gone`, and on window close.
- **Request path**: renderer `pp:sc:req` → validation (section 7) → main renumbers `id` to a wire id unique across all windows and remembers `(wire id) → (window, renderer id)` → one line on stdin. Back-pressure: Node queues the stdin writes in memory; main never drops a request (the per-connection in-flight limit bounds the queue).
- **Frame path, one ordered channel**: main reads stdout line by line (cap = `maxFrameBytes`; an overlong or unparseable line from the sidecar = protocol violation → treat as a crash), parses, and:
  - `res`/`progress`: maps the wire id back, restores the renderer's `id` and sends it with `webContents.send("pp:sc:frame", frame)` to that window only;
  - `evt`/`status`: sends the same frame to every window of the vault;
  - in stdout order, synchronously in the read loop, so each window receives its frames in sidecar order. Main never uses `invoke` replies for responses (that would be a second channel with no order relative to events).
- **Host frames**: `link up/down` (SIDECAR-PROTOCOL.md section 10) on the same channel.
- **stderr**: each line is parsed as the sidecar's JSON log line and appended to the main log (section 12); a line that is not valid JSON or longer than 4 KiB is dropped and counted.
- **Not forwarded**: `$` host methods (main calls them itself), any absolute path, anything from a sender that failed the sender check.
- **Quit**: on `before-quit`, ask every window to flush pending saves (the web app's existing flush on `pagehide`), close the sidecar's stdin, wait up to 5 s for exit, then kill. Quitting never waits on the network.

## 9. Vaults (paths stay in main)

- Main stores the recent list in `userData/vaults.json`: `[{id, path, name, lastOpenedAt}]`, `id` random (not the path). The renderer only ever sees `VaultRef`.
- **Choosing a folder** (`vault.choose`): reject (with a dialog in main) the root of a drive, the user's home folder itself, system folders (`%WINDIR%`, `%ProgramFiles%`, `%ProgramData%`, the app's install folder, userData), a folder inside another open vault's `.postapad/`, and network paths that do not answer. Warn but allow a folder that already has many non-Markdown files.
- **Default**: `Documents\Postapad`, created on first run with the user's consent in the first-run screen ("choose another folder" offered).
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

## 13. Network

- Default: **no request leaves the machine.** The renderer is limited by the CSP (`connect-src 'self'`, no remote images or fonts). Main makes requests only for an update check the user started (or opted into at start-up).
- The update check (section 15) is the one request main makes: `GET https://api.github.com/repos/postapad/postapad/releases?per_page=30`, https only, host allowlist `api.github.com`, redirects refused, `User-Agent: Postapad-desktop` and no other identifying data, 10 s timeout per attempt, up to 3 attempts with backoff (network errors and 5xx only), body capped at 2 MiB. A loopback test feed (`POSTAPAD_UPDATE_FEED`) is honoured only by an unpackaged app.
- Defence in depth on the default session (`webRequest.onBeforeRequest`): cancel every request whose scheme is not `app`, `blob`, `data`, `devtools`, or `https`; cancel `https` requests whose `resourceType` is `mainFrame`, and `https` requests started by an `app://postapad` frame that are not frame loads of an embed origin. Requests made inside an embed frame (the player's own resources) are allowed only while embeds are enabled.
- Spell checking: Windows uses the system spell checker (no download). On other platforms Hunspell dictionaries would be downloaded from a Google CDN (unverified for the current Electron version); there spellcheck stays off until a test proves no request is made.
- Electron e2e records every `webRequest` and fails on any URL that is not `app://postapad`, `blob:` or `data:` in the default configuration.

## 14. Packaging and fuses

- electron-builder, NSIS x64, per-user install (no admin), `--publish never` in every build job.
- `extraResources`: `postapad.exe` (the Rust binary, release build, `--locked`). Embedded web files live inside the app archive (`web/`).
- Fuses (`@electron/fuses`, applied after packing): `RunAsNode` off, `EnableNodeOptionsEnvironmentVariable` off, `EnableNodeCliInspectArguments` off, `EnableCookieEncryption` on, `OnlyLoadAppFromAsar` on, `EnableEmbeddedAsarIntegrityValidation` on (Windows support to verify on the target Electron version), `GrantFileProtocolExtraPrivileges` off, `LoadBrowserProcessSpecificV8Snapshot` off.
- Unsigned builds are allowed for development and CI; release notes say so and describe SmartScreen's "Run anyway".
- The installer and uninstaller never touch the vault folder or userData.

## 15. Updates (summary)

- Installer updates only: the web build is embedded and versioned with the shell; no service worker, no web-layer download in this version.
- Check (`apps/electron/src/main/update/`): main asks the GitHub Releases list of the app's repository only when the user clicks Help > Check for updates, or at start-up when the user turned on Settings > Updates > "Check for updates on start" (off by default; once per window session). The answer is schema-checked (fail closed on any malformed entry), drafts, pre-releases and tags other than `v<semver>` are skipped, and only a version strictly newer than the running app is offered (no downgrade). No releases (empty list or 404) is "up to date".
- No in-app download or install: "Download installer" opens the Release page in the default browser; its address is built from the validated tag, never taken from the response. `update.install` rejects as unsupported.
- Unpacked/dev builds without a test feed report `disabled` and make no request.
- Version seams: `SHELL_API` (this preload interface), `sidecarApi` (storage protocol). Version numbers live in `index.html` meta and the package manifest only, never inside bundled web JavaScript.

## 16. Security test checklist

Unit (vitest, no Electron):

- [ ] Routing table of section 3.4, including every 400/404 case and MIME types.
- [ ] CSP header equals `cspHeader()` from `apps/web/csp.ts` (imported, not copied) and contains `frame-ancestors 'none'`.
- [ ] Window-open policy table (section 5.2) as a pure function: app note/attachment URLs allowed; `http/https/mailto` → external; `file:`, `javascript:`, `data:`, `blob:`, `app://postapad/other`, `app://evil/` denied.
- [ ] `openExternal` validator: accepts `https://example.com`, `mailto:a@b`; rejects `file:///C:/`, `javascript:alert(1)`, `https://user:pw@host/`, `ms-settings:`, an 8 KiB+1 string, non-strings.
- [ ] Sender check: wrong URL, subframe sender, unknown window → rejected.
- [ ] `backend.request` validation: unknown method, `$hello`/`$locate` from a renderer, extra keys, non-integer id, duplicate in-flight id, oversize text, `group: "C:\\x"`, `group: "/etc"`, `group: "a/../b"`, `name: "..\\x"`, `name` with NUL → error frame, nothing written to stdin.
- [ ] `saveFile` name rules; `files.onOpen` argument filter (switch arguments, non-`.md`, directories, links, missing files, > 16 MiB).
- [ ] Window-state sanitizer (off-screen, absurd sizes, corrupt JSON).
- [ ] Log redaction: a fake log record containing a vault path, home path, a note title and an API-key-shaped string is written without them.
- [ ] Main ↔ sidecar with a fake sidecar (Node script speaking NDJSON): frames reach the right window in order; events before responses; renumbered ids map back; crash → `outcome-unknown` errors, `link down`, backoff restart, `link up`, connections re-opened; exit codes 2/3/4 not restarted; oversize stdout line → treated as crash.

Electron e2e (Playwright `_electron`, per-test temp userData and vault, CSP/console fixture):

- [ ] Boots the embedded web build on `app://postapad/` with zero CSP violations and zero console errors.
- [ ] `window.require`, `process`, `ipcRenderer` are undefined in the page; `postapadDesktop` is frozen and has exactly the members of section 6.
- [ ] Traversal URLs fetched from the page (`/%2e%2e/…`, `/a%5cb`) fail; `/sw.js` is 404.
- [ ] A note link to `https://example.com` calls the stubbed `shell.openExternal` and does not navigate; `location.href = "https://example.com"` is blocked; `window.open("file:///C:/Windows")` returns null.
- [ ] Permission requests (`getUserMedia`, `Notification.requestPermission`, geolocation) are denied; clipboard write works.
- [ ] No request to any URL other than `app://postapad`, `blob:`, `data:` during a scripted session in the default configuration.
- [ ] Note windows open on `app://postapad/?view=note…` with the same preferences (checked through `webContents.getLastWebPreferences()`).
- [ ] Second launch with a `.md` path focuses the first window and delivers `OpenedFile`; the renderer never receives an absolute path.
- [ ] Sidecar killed mid-edit: banner appears, text kept, sidecar restarts, the edit saves.
- [ ] Packaged build (manual, release checklist): fuses read back with `npx @electron/fuses read`; `ELECTRON_RUN_AS_NODE=1 Postapad.exe` does not run Node; `--inspect` is ignored; uninstall leaves the vault and userData.
