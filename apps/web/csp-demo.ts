// The Content-Security-Policy of the demo build (VITE_DEMO=1, a copy of the app that keeps nothing and makes no
// network request). Kept apart from csp.ts, which the app's own bundle imports: nothing here may change that bundle.
import { CSP_DIRECTIVES } from "./csp.ts";

/**
 * The demo needs less than the app: the page reaches only its own files, runs no plugin, loads no worker, no manifest
 * and no frame.
 */
export const CSP_DEMO_DIRECTIVES: Record<string, string[]> = {
  ...CSP_DIRECTIVES,
  // The demo runs no plugins and no QR scanner: no boot hash, no blob: scripts, no WebAssembly.
  "script-src": ["'self'"],
  "connect-src": ["'self'"],
  "frame-src": ["'none'"],
  "worker-src": ["'none'"],
  "manifest-src": ["'none'"],
};

const serialize = (d: Record<string, string[]>): string =>
  Object.entries(d)
    .map(([k, v]) => `${k} ${v.join(" ")}`)
    .join("; ");

/** Policy string for the <meta http-equiv> tag of the demo build. */
export const cspMetaDemo = (): string => serialize(CSP_DEMO_DIRECTIVES);
