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
| manifest-src | 'self' | Web app manifest (`/manifest.webmanifest`) |
| object-src | 'none' | No plugins |
| base-uri, form-action | 'self' | Prevent base/form hijacking |
| frame-ancestors (header only) | 'none' | Not supported in meta tags; applied by the desktop shell |

There are currently no exceptions (`worker-src` and `manifest-src` only restate the same-origin default for the installable app).

## Offline cache

The service worker only handles same-origin GET requests under its scope, only creates and deletes Cache Storage entries named `postapad-*`, and never uses the global `caches.match()`. It makes no network requests other than fetching the app's own files. Any future opt-in feature that needs an external origin must add one commented line in `csp.ts` and a row here.

## Links in notes

Rules in [FORMAT.md §6.3](FORMAT.md). Only `http://`, `https://` and `mailto:` URLs can be opened (`isOpenableUrl` in `packages/core/src/links/`); they open outside the app (a new tab with `noopener`/`noreferrer`, or the system browser on desktop) and never navigate the app window. Note links open the note inside the app. Postapad fetches nothing a note points to (no previews, page titles or remote images; `img-src` above already blocks remote images).

## Testing

End-to-end tests fail on any CSP violation, console error or uncaught page error (`apps/web/e2e/fixtures.ts`).

## Reporting

Please report vulnerabilities privately via GitHub security advisories.
