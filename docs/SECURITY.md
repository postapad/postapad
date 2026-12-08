# Security

Postapad makes no external network requests by default: no CDN, external fonts or analytics.

## Content-Security-Policy

Defined once in `apps/web/csp.ts`, injected as a `<meta>` tag at build time (and reusable as an Electron response header).

| Directive | Value | Reason |
| --- | --- | --- |
| default-src | 'self' | Strict fallback, own origin only |
| script-src | 'self' | No inline or eval scripts |
| style-src | 'self' | No inline styles |
| img-src | 'self' data: blob: | data: for small inline icons, blob: for local object URLs |
| font-src | 'self' | Bundled fonts only |
| connect-src | 'self' https://api.github.com | **Exception** (web build only): the opt-in git backup (Settings > Git backup) calls the GitHub REST API from the page. Only that origin; the page refuses any other URL, and the startup connect lock admits it only while a repository is connected (the first connect needs one reload). The desktop header keeps `'self'` because Electron main makes the call |
| worker-src | 'self' | The offline service worker (`/sw.js`, registered at the app scope only); same-origin only |
| frame-src | 'self' https://www.youtube-nocookie.com https://player.vimeo.com | **Exception**: opt-in video embeds (Settings > Links and embeds, off by default). Blocked at startup while off, see below |
| manifest-src | 'self' | Web app manifest (`/manifest.webmanifest`) |
| object-src | 'none' | No plugins |
| base-uri, form-action | 'self' | Prevent base/form hijacking |
| frame-ancestors (header only) | 'none' | Not supported in meta tags; applied by the desktop shell |

The exceptions are `frame-src` for opt-in video embeds and `connect-src` for the opt-in git backup (`worker-src` and `manifest-src` only restate the same-origin default for the installable app).

### Video embeds (frame-src)

A static host (GitHub Pages) can only ship one fixed `<meta>` policy, so the two player origins are listed in it. To keep frames blocked by the browser itself while the setting is off, the app adds a second policy, `frame-src 'none'` (`CSP_FRAMES_OFF` in `csp.ts`), as the first thing at startup. A document enforces every policy it has, so with the setting off no frame can load at all, whatever the app code does. A policy cannot be removed again: turning embeds on in a session that started with them off asks for a reload; turning them off adds the lock at once and removes any player.

With embeds on, a YouTube or Vimeo link in a note gets a placeholder; the player loads only after a click on that placeholder, from `www.youtube-nocookie.com` (privacy-enhanced mode) or `player.vimeo.com` (`dnt=1`), in an iframe with `sandbox="allow-scripts allow-same-origin"` (cross-origin, so it cannot reach the app; no popups or top navigation), `allow="fullscreen; picture-in-picture"` and `referrerpolicy="strict-origin"`. Loading a player contacts that site; the setting says so. The note keeps the plain link; nothing is written to it.

The link preview (also off by default) needs no exception: it shows the link text written in the note and the URL's host, and fetches nothing.

## Offline cache

The service worker only handles same-origin GET requests under its scope, only creates and deletes Cache Storage entries named `postapad-*`, and never uses the global `caches.match()`. It makes no network requests other than fetching the app's own files. Any future opt-in feature that needs an external origin must add one commented line in `csp.ts` and a row here.

## Desktop app (Electron)

The desktop shell loads the same web build from its own `app://postapad` origin with context isolation and the sandbox on. Details are in [DESKTOP.md](DESKTOP.md): window and navigation isolation (section 5), validation of every IPC call in the main process (section 7), no network by default (section 13), and the Electron fuses plus the unsigned installer (section 14). The fuses of the packaged `Postapad.exe` are read back and compared with the build config in CI (`scripts/check-fuses.mjs`).

## Desktop update check (opt-in network request)

The desktop app's main process asks GitHub Releases (`https://api.github.com`, nothing else) for a newer installer only when the user chooses Help > Check for updates, or at start when Settings > Updates > "Check for updates on start" is on (off by default). The renderer's CSP is unchanged (`connect-src 'self'`). The installer is never downloaded by the app; "Download installer" opens the Release page in the browser. Details: [DESKTOP.md](DESKTOP.md) sections 13 and 15.

### Signed app content updates

Since the same check also asks `https://postapad.isaack.dev` for `release.json` and `release.json.sig`, a newer web build can be downloaded by the desktop app, after the user presses Download. This is the one code-update path in the app, so it is fail closed:

- The signature (ed25519) covers the exact bytes of `release.json`; the shell verifies it with public keys built into the app (two keys: active and standby) before reading the manifest. No valid signature, no update. A compromised website, CDN or network cannot make the app run other code.
- Every file is checked against the signed SHA-256 and size when downloaded and again before each response is served.
- Only strictly newer versions are accepted, against a stored floor that never decreases (no replay of an old signed release). A layer that needs a newer shell or a different CSP is never run.
- The CSP, network policy and file-type table belong to the shell and do not change with the downloaded layer.
- Requests come from the main process only, on a user-started check (or the opted-in start check), https only, one allowed host, no redirects, no cookies, no identifiers beyond the user agent `Postapad-desktop`.
- Reload flushes every window's notes before switching; a layer that fails to start is rolled back automatically and not offered again.
- The signing key lives only in the protected `web-release` environment of the CI; see [RELEASING.md](../RELEASING.md). A leaked key is replaced by switching to the standby key and shipping a shell that drops the old one; shells that have not updated yet still trust the leaked key until they do.
- Known limit: a host that withholds updates (or keeps serving the current release) cannot be detected from the app, since manifests carry no expiry.

## Links in notes

Rules in [FORMAT.md §6.3](FORMAT.md). Only `http://`, `https://` and `mailto:` URLs can be opened (`isOpenableUrl` in `packages/core/src/links/`); they open outside the app (a new tab with `noopener`/`noreferrer`, or the system browser on desktop) and never navigate the app window. Note links open the note inside the app. Postapad fetches nothing a note points to (no page titles, icons or remote images; `img-src` above already blocks remote images). The optional link preview cards use only the note's own text; links on them open outside the app like any other.

## AI (optional)

- Off by default. Until you turn AI on and add a provider, the app makes no AI requests and shows no AI controls.
- Keys stay on this device. On the desktop app a key is stored in the OS keychain and only the main process uses it; on the web app a key lives in memory for the session, and is kept (sealed in IndexedDB) only if you tick "remember key". Keys are never written to settings, logs, exports, debug information or URLs.
- Requests go only to the providers you configure: the desktop app reaches only the origins of your providers, and the web app's content security policy only allows connections to them.
- On the desktop app, each page tells the main process once, as it starts, which provider origins it may use (none while AI is off); main ignores any later attempt to add one until the page loads again. The page's start is marked by the preload's first message, in the same ordered stream as the page's own messages, so the order of navigation events cannot leave a new page with the old page's list or with none; messages from an older document of the same window are refused. A window opened by a page never gets an origin that page did not have, and app windows can only show the app page itself. What stays possible, by design: the origins you had configured when the page started stay reachable until it reloads, even if you remove a provider meanwhile (a key is still only sent to the address it was saved for); and a script that could change your saved settings and then reload the page would be trusted like your own settings. A provider name on the internet must use https, so the certificate check stops a name that is redirected (DNS rebinding) to a machine on your network; plain http is accepted only for this computer (`localhost`, `127.0.0.1`, `[::1]`; other `*.localhost` names count as internet names on the desktop, since the system may look them up in DNS) and local network names, which you chose yourself.
- The Antigravity CLI provider (a local program the desktop app starts) only gives text answers. Started plainly, the CLI is an agent that can edit files, read outside its folder, run commands and search the web, so text injected through a note could make it act. Each run therefore uses an agent with no tools, written into a new empty temporary folder, plus settings for that run only that deny every file, command, URL and MCP permission; the prompt goes to the CLI (on stdin, never on the command line) only after the CLI confirms that agent and its strict permission mode, and any tool step or unknown event ends the run. The CLI still offers one tool that cannot start work (listing and stopping its own background tasks, of which a run has none). The limits were checked with a specific agy version; the AI settings warn when a different version is installed. Nothing from the page reaches the command line or the environment, the process starts without a shell and with a minimal environment, at most 2 runs per window and 4 in total, and its error text is redacted before it reaches the page. The provider must still be added in the AI settings, and runs only when the program is installed; `POSTAPAD_AI_AGY=0` switches it off. What you send is kept in the CLI's own conversation history, as when you use the CLI directly.

## Testing

End-to-end tests fail on any CSP violation, console error or uncaught page error (`apps/web/e2e/fixtures.ts`).

## Reporting

Please report vulnerabilities privately via GitHub security advisories.
