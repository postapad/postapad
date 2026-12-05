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
| worker-src | 'self' | Same-origin workers and service worker only |
| manifest-src | 'self' | Web app manifest |
| object-src | 'none' | No plugins |
| base-uri, form-action | 'self' | Prevent base/form hijacking |
| frame-ancestors (header only) | 'none' | Not supported in meta tags; applied by the desktop shell |

There are currently no exceptions. Any future opt-in feature that needs an external origin must add one commented line in `csp.ts` and a row here.

## Testing

End-to-end tests fail on any CSP violation, console error or uncaught page error (`apps/web/e2e/fixtures.ts`).

## Reporting

Please report vulnerabilities privately via GitHub security advisories.
