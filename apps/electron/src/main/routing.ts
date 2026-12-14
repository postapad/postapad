// Pure routing for the privileged app://postapad origin. No Electron or Node imports: unit-tested on its own.
import { cspHeader, NET_FRAME_FILE, netFrameCspHeader } from "../../../web/csp";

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
  // A plugin package: opaque bytes the app reads and verifies, never executed or rendered from here.
  "postapad-plugin": "application/octet-stream",
};

export const KNOWN_EXTENSIONS: readonly string[] = Object.keys(MIME);

export function mimeFor(path: string): string {
  const last = path.slice(path.lastIndexOf("/") + 1);
  const dot = last.lastIndexOf(".");
  const ext = dot < 0 ? "" : last.slice(dot + 1).toLowerCase();
  return MIME[ext] ?? "application/octet-stream";
}

/**
 * Headers of every app:// response, errors included. The net frame document (`file`: its path in the layer) gets its
 * own, narrower policy; every other response carries the page's.
 */
export function responseHeaders(mime: string, file?: string): Record<string, string> {
  return {
    "Content-Security-Policy": file === NET_FRAME_FILE ? netFrameCspHeader() : cspHeader(),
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
  listed: { has(path: string): boolean },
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

// ---- Layered serving (signed web-layer updates) -------------------------------------------------------------

/**
 * Files the shell itself owns, always read from the embedded root whatever layer runs: they describe this shell's
 * own build (the sidecar's licences), and the PWA host that publishes layers does not have them.
 */
export const SHELL_OWNED: ReadonlySet<string> = new Set(["rust-licenses.txt"]);

/** A web layer as routing sees it. */
export interface ListedLayer {
  readonly listed: ReadonlySet<string>;
}

export interface LayeredRoute<L> {
  route: RouteResult;
  /** Where the file comes from: the shell's embedded root, a layer, or nowhere (error status). */
  from: "shell" | L | null;
}

/**
 * Routes a request across layers: shell-owned files first, then the running layer `current`. A non-navigation miss
 * in `current` (a lazy chunk of a window still on the old layer) is looked up in `fallbacks` in order (previous,
 * embedded); hashed asset names make that safe. `index.html` is never taken from a fallback.
 */
export function routeLayered<L extends ListedLayer>(
  method: string,
  url: string,
  fetchDest: string,
  current: L,
  fallbacks: readonly L[],
): LayeredRoute<L> {
  const route = resolveRequest(method, url, fetchDest, {
    has: (p) =>
      SHELL_OWNED.has(p) || current.listed.has(p) || fallbacks.some((f) => f.listed.has(p)),
  });
  if (route.status !== 200 || route.file === undefined) return { route, from: null };
  const file = route.file;
  if (SHELL_OWNED.has(file)) return { route, from: "shell" };
  if (current.listed.has(file)) return { route, from: current };
  const fallback =
    route.navigation || file === "index.html"
      ? undefined
      : fallbacks.find((f) => f.listed.has(file));
  return fallback ? { route, from: fallback } : { route: fail(404), from: null };
}

/** A layer that can read its files (`read` rejects with a corrupt-blob error when a stored file fails its hash). */
export interface ReadableLayer extends ListedLayer {
  readonly id: string | null;
  read(path: string): Promise<Uint8Array>;
}

export interface ServeDeps<L extends ReadableLayer> {
  current(): L;
  fallbacks(): readonly L[];
  /** Reads a shell-owned file from the embedded root. */
  readShell(path: string): Promise<Uint8Array>;
  isCorrupt(error: unknown): boolean;
  /** A file of `layer` failed its hash on read: the caller rolls the layer back; settles when the rollback is done. */
  onCorrupt(layer: L): Promise<void> | void;
  onUnreadable(): void;
}

export interface ServedResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array | string | null;
}

/** Answers one app:// request from the chosen layer. Every response carries the shell's CSP and MIME type. */
export async function serveLayered<L extends ReadableLayer>(
  method: string,
  url: string,
  fetchDest: string,
  deps: ServeDeps<L>,
  retryAfterRollback = true,
): Promise<ServedResponse> {
  const { route, from } = routeLayered(method, url, fetchDest, deps.current(), deps.fallbacks());
  const headers = responseHeaders(route.mime, route.file);
  const notFound = (): ServedResponse => ({
    status: 404,
    headers: responseHeaders(TEXT),
    body: "Not found",
  });
  if (route.status !== 200 || route.file === undefined || from === null) {
    return {
      status: route.status,
      headers,
      body: route.status === 404 ? "Not found" : "Bad request",
    };
  }
  let body: Uint8Array;
  try {
    body = from === "shell" ? await deps.readShell(route.file) : await from.read(route.file);
  } catch (e) {
    if (from === "shell" || !deps.isCorrupt(e)) {
      deps.onUnreadable();
      return notFound();
    }
    // Never left unhandled: a failed rollback is the updater's to log; this request is still answered.
    const rollback = Promise.resolve(deps.onCorrupt(from)).catch(() => undefined);
    // A page load waits for the rollback and is answered once more from the layer it switched to. The rollback's
    // reload cannot be relied on here: a window whose first load is still in flight is not an app window yet.
    // `route.navigation`, not the fetch destination: Linux sends no Sec-Fetch-Dest for app:// page loads.
    if (route.navigation && retryAfterRollback) {
      await rollback;
      return serveLayered(method, url, fetchDest, deps, false);
    }
    return notFound();
  }
  return { status: 200, headers, body: method === "HEAD" ? null : body };
}
