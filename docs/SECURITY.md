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
| connect-src | 'self' | No network beyond the app origin |
| worker-src | 'self' | The offline service worker (`/sw.js`, registered at the app scope only); same-origin only |
| frame-src | 'self' https://www.youtube-nocookie.com https://player.vimeo.com | **Exception**: opt-in video embeds (Settings > Links and embeds, off by default). Blocked at startup while off, see below |
| manifest-src | 'self' | Web app manifest (`/manifest.webmanifest`) |
| object-src | 'none' | No plugins |
| base-uri, form-action | 'self' | Prevent base/form hijacking |
| frame-ancestors (header only) | 'none' | Not supported in meta tags; applied by the desktop shell |

The only exception is `frame-src` for opt-in video embeds (`worker-src` and `manifest-src` only restate the same-origin default for the installable app).

### Video embeds (frame-src)

A static host (GitHub Pages) can only ship one fixed `<meta>` policy, so the two player origins are listed in it. To keep frames blocked by the browser itself while the setting is off, the app adds a second policy, `frame-src 'none'` (`CSP_FRAMES_OFF` in `csp.ts`), as the first thing at startup. A document enforces every policy it has, so with the setting off no frame can load at all, whatever the app code does. A policy cannot be removed again: turning embeds on in a session that started with them off asks for a reload; turning them off adds the lock at once and removes any player.

With embeds on, a YouTube or Vimeo link in a note gets a placeholder; the player loads only after a click on that placeholder, from `www.youtube-nocookie.com` (privacy-enhanced mode) or `player.vimeo.com` (`dnt=1`), in an iframe with `sandbox="allow-scripts allow-same-origin"` (cross-origin, so it cannot reach the app; no popups or top navigation), `allow="fullscreen; picture-in-picture"` and `referrerpolicy="strict-origin"`. Loading a player contacts that site; the setting says so. The note keeps the plain link; nothing is written to it.

The link preview (also off by default) needs no exception: it shows the link text written in the note and the URL's host, and fetches nothing. `connect-src` stays `'self'`.

## Offline cache

The service worker only handles same-origin GET requests under its scope, only creates and deletes Cache Storage entries named `postapad-*`, and never uses the global `caches.match()`. It makes no network requests other than fetching the app's own files. Any future opt-in feature that needs an external origin must add one commented line in `csp.ts` and a row here.

## Desktop app (Electron)

The desktop shell loads the same web build from its own `app://postapad` origin with context isolation and the sandbox on. Details are in [DESKTOP.md](DESKTOP.md): window and navigation isolation (section 5), validation of every IPC call in the main process (section 7), no network by default (section 13), and the Electron fuses plus the unsigned installer (section 14). The fuses of the packaged `Postapad.exe` are read back and compared with the build config in CI (`scripts/check-fuses.mjs`).

## Desktop update check (opt-in network request)

The desktop app's main process asks GitHub Releases (`https://api.github.com`, nothing else) for a newer installer only when the user chooses Help > Check for updates, or at start when Settings > Updates > "Check for updates on start" is on (off by default). The renderer's CSP is unchanged (`connect-src 'self'`). Nothing is downloaded or installed in the app; "Download installer" opens the Release page in the browser. Details: [DESKTOP.md](DESKTOP.md) sections 13 and 15.

## Links in notes

Rules in [FORMAT.md §6.3](FORMAT.md). Only `http://`, `https://` and `mailto:` URLs can be opened (`isOpenableUrl` in `packages/core/src/links/`); they open outside the app (a new tab with `noopener`/`noreferrer`, or the system browser on desktop) and never navigate the app window. Note links open the note inside the app. Postapad fetches nothing a note points to (no page titles, icons or remote images; `img-src` above already blocks remote images). The optional link preview cards use only the note's own text; links on them open outside the app like any other.

## Testing

End-to-end tests fail on any CSP violation, console error or uncaught page error (`apps/web/e2e/fixtures.ts`).

## Reporting

Please report vulnerabilities privately via GitHub security advisories.
