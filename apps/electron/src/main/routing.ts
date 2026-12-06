// Pure routing for the privileged app://postapad origin. No Electron or Node imports: unit-tested on its own.
import { cspHeader } from "../../../web/csp";

export const APP_HOST = "postapad";

export interface RouteResult {
  status: number;
  /** Path (relative to the web root, as listed in files.json) to serve; absent on errors. */
  file?: string;
  /** True when the request is a page navigation answered with index.html. */
  navigation: boolean;
  mime: string;
}

const TEXT = "text/plain; charset=utf-8";

const MIME: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json; charset=utf-8",
  webmanifest: "application/manifest+json; charset=utf-8",
  wasm: "application/wasm",
  png: "image/png",
  jpg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  otf: "font/otf",
  txt: TEXT,
};

export const KNOWN_EXTENSIONS: readonly string[] = Object.keys(MIME);

export function mimeFor(path: string): string {
  const last = path.slice(path.lastIndexOf("/") + 1);
  const dot = last.lastIndexOf(".");
  const ext = dot < 0 ? "" : last.slice(dot + 1).toLowerCase();
  return MIME[ext] ?? "application/octet-stream";
}

/** Headers of every app:// response, errors included. */
export function responseHeaders(mime: string): Record<string, string> {
  return {
    "Content-Security-Policy": cspHeader(),
    "Content-Type": mime,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-cache",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Resource-Policy": "same-origin",
  };
}

const NEVER_SERVED: ReadonlySet<string> = new Set(["sw.js", "CNAME"]);

const fail = (status: number): RouteResult => ({ status, navigation: false, mime: TEXT });

// eslint-disable-next-line no-control-regex -- rejecting control characters is the point
const BAD_SEGMENT_CHARS = /[\\/:\u0000-\u001f\u007f]/;

/**
 * Splits `app://postapad<path>?<query>#<hash>` by hand: the URL parser would fold `%2e%2e` and `..` away
 * before the path could be inspected. Returns null when the string is not an app:// URL.
 */
function splitAppUrl(url: string): { authority: string; path: string } | null {
  const m = /^app:\/\/([^/?#]*)([^?#]*)/i.exec(url);
  if (!m) return null;
  return { authority: m[1] ?? "", path: m[2] ?? "" };
}

/** True when `url` is exactly the app origin (scheme app:, host postapad, no port or credentials). */
export function isAppOrigin(url: string): boolean {
  const parts = splitAppUrl(url);
  if (!parts || parts.authority !== APP_HOST) return false;
  try {
    return new URL(url).protocol === "app:";
  } catch {
    return false;
  }
}

export function resolveRequest(
  method: string,
  url: string,
  fetchDest: string,
  listed: ReadonlySet<string>,
): RouteResult {
  const parts = splitAppUrl(url);
  if (!parts) return fail(404);
  try {
    new URL(url);
  } catch {
    return fail(400);
  }
  const authority = parts.authority;
  if (authority.includes("@") || /:\d*$/.test(authority)) return fail(400);
  if (authority !== APP_HOST) return fail(404);
  if (method !== "GET" && method !== "HEAD") return fail(405);

  const raw = parts.path.startsWith("/") ? parts.path.slice(1) : parts.path;
  const rawSegments = raw.split("/");
  const segments: string[] = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const rawSeg = rawSegments[i] ?? "";
    let seg: string;
    try {
      seg = decodeURIComponent(rawSeg);
    } catch {
      return fail(400);
    }
    if (seg === "." || seg === ".." || BAD_SEGMENT_CHARS.test(seg)) return fail(400);
    if (seg === "" && i !== rawSegments.length - 1) return fail(400);
    segments.push(seg);
  }
  // A literal "%" after one decode means double-encoded input: never a listed name.
  if (segments.some((s) => s.includes("%"))) return fail(404);

  // Files the web build contains but the desktop app never serves (no service worker, no hosting file).
  if (fetchDest !== "document" && NEVER_SERVED.has(segments.join("/"))) return fail(404);

  const last = segments[segments.length - 1] ?? "";
  const navigation = last === "" || fetchDest === "document" || !last.includes(".");
  const file = navigation ? "index.html" : segments.join("/");
  if (!listed.has(file)) return fail(404);
  return { status: 200, file, navigation, mime: mimeFor(file) };
}
