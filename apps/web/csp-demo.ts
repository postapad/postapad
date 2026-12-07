// The Content-Security-Policy of the demo build (VITE_DEMO=1, a copy of the app that keeps nothing and makes no
// network request). Kept apart from csp.ts, which the app's own bundle imports: nothing here may change that bundle.
import { CSP_DIRECTIVES } from "./csp.ts";

/**
 * The demo needs less than the app: the page reaches only its own files, loads no worker, no manifest and no frame.
 */
export const CSP_DEMO_DIRECTIVES: Record<string, string[]> = {
  ...CSP_DIRECTIVES,
  "connect-src": ["'self'"],
  "frame-src": ["'none'"],
  "worker-src": ["'none'"],
  "manifest-src": ["'none'"],
};

/**
 * Header-only extra for the demo: it may be framed by pages of its own origin and nobody else. A static host cannot
 * set a header, so the <meta> policy leaves it out; a host that can set headers adds this one.
 */
export const CSP_DEMO_HEADER_ONLY: Record<string, string[]> = {
  "frame-ancestors": ["'self'"],
};

const serialize = (d: Record<string, string[]>): string =>
  Object.entries(d)
    .map(([k, v]) => `${k} ${v.join(" ")}`)
    .join("; ");

/** Policy string for the <meta http-equiv> tag of the demo build. */
export const cspMetaDemo = (): string => serialize(CSP_DEMO_DIRECTIVES);

/** Policy string for an HTTP response header serving the demo build. */
export const cspHeaderDemo = (): string =>
  serialize({ ...CSP_DEMO_DIRECTIVES, ...CSP_DEMO_HEADER_ONLY });
