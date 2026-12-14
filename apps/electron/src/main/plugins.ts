// Plugin support in main (docs/DESKTOP.md section 17). No Electron imports: unit-tested on its own.
//
// - Safe mode: `--safe-mode` on the command line opens the app page with the web app's own safe-mode address, so the
//   page itself takes the plugin sources out of its policy before anything can create a plugin frame. Main never
//   hands argv to a page.
// - Network grants: the main window's page declares, once per page load, the origins granted to enabled plugins (the
//   same list its connect lock admits). The request filter lets that page's top-frame fetches reach exactly those
//   origins; everything else stays cancelled as before.
// - Packages from a URL: main asks the user, then downloads over https with no cookies, a size cap and a time limit.
//   The bytes go back to the page, which verifies them like a file the user picked.
import { isNetOrigin, LIMITS, SAFE_MODE_FLAG, SAFE_MODE_QUERY } from "@postapad/plugin-api";
import type { DesktopPluginDownload } from "@postapad/core";

// ---- Safe mode ------------------------------------------------------------------------------------------------

/** The address the main window opens: the app page, with the web app's safe-mode query when the flag was given. */
export function startUrl(appUrl: string, argv: readonly string[]): string {
  if (!argv.slice(1).includes(SAFE_MODE_FLAG)) return appUrl;
  const u = new URL(appUrl);
  u.searchParams.set(SAFE_MODE_QUERY, "1");
  return u.toString();
}

// ---- Network grants -------------------------------------------------------------------------------------------

/** The identity of a frame (render process and frame routing id): a document after a process swap has another. */
export function frameKeyOf(frame: unknown): string | null {
  try {
    const f = frame as { processId?: unknown; routingId?: unknown } | null | undefined;
    return f && typeof f.processId === "number" && typeof f.routingId === "number"
      ? `${String(f.processId)}:${String(f.routingId)}`
      : null;
  } catch {
    return null; // a frame object whose frame is already gone
  }
}

/** At most this many origins in one declaration (the page keeps no more either). */
export const MAX_DECLARED_ORIGINS = 100;

/**
 * A declaration as main accepts it: an array of plugin network origins (the plugin API's rule: https, or http on
 * loopback), each written as `URL.origin` writes it (default port dropped), else null.
 */
export function validateNetOrigins(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_DECLARED_ORIGINS) return null;
  const out = new Set<string>();
  for (const o of value as unknown[]) {
    if (!isNetOrigin(o)) return null;
    out.add(new URL(o).origin);
  }
  return [...out];
}

/** Request types a page's `fetch` (and its CORS preflight) can have in the request filter. */
const FETCH_TYPES = new Set(["xhr", "other"]);
/** Request type of a page's WebSocket (plugin `net.socket`). */
const SOCKET_TYPE = "webSocket";

export type DeclareNetResult =
  "ok" | "invalid" | "already-declared" | "not-started" | "not-main-window";

export interface PluginNetRequest {
  url: string;
  resourceType: string;
  /** The window (web contents id) of the request, if known. */
  webContentsId: number | undefined;
  /** The requesting frame as `processId:routingId`, or null when unknown (navigated, destroyed, browser-made). */
  frame: string | null;
}

export interface PluginNet {
  /**
   * A new document started in the window's top frame (its preload's boot message, the first IPC message of every
   * page). Drops the old page's declaration; `frame` is the new document's frame (null: an untrusted boot, nothing
   * can be declared until the next one).
   */
  pageStarted(owner: number, frame: string | null): void;
  /** The page's one declaration. Only the main window (`isMainWindow`) and only the frame that booted may declare. */
  declare(
    owner: number,
    frame: string | null,
    isMainWindow: boolean,
    origins: unknown,
  ): DeclareNetResult;
  /** True when the request filter must let this request through: a fetch of the declaring page to a declared origin. */
  admits(req: PluginNetRequest): boolean;
  /** The window or its renderer is gone. */
  forget(owner: number): void;
}

/** The origin of a URL the way a declaration names it (lower case, default port dropped), or null. */
function requestOrigin(url: string, socket = false): string | null {
  try {
    const u = new URL(url);
    if (u.username !== "" || u.password !== "") return null;
    if (socket) {
      // A socket reaches the granted origin of its scheme: wss on https, and ws only on a loopback http origin.
      if (u.protocol === "wss:") return `https://${u.host}`;
      if (u.protocol === "ws:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1"))
        return `http://${u.host}`;
      return null;
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

export function createPluginNet(): PluginNet {
  const pages = new Map<number, { frame: string; origins: ReadonlySet<string> | null }>();
  return {
    pageStarted(owner, frame) {
      if (frame === null) pages.delete(owner);
      else pages.set(owner, { frame, origins: null });
    },
    declare(owner, frame, isMainWindow, origins) {
      const page = pages.get(owner);
      if (!page || frame === null || page.frame !== frame) return "not-started";
      if (!isMainWindow) return "not-main-window";
      if (page.origins !== null) return "already-declared";
      const list = validateNetOrigins(origins);
      if (list === null) return "invalid";
      page.origins = new Set(list);
      return "ok";
    },
    admits(req) {
      const socket = req.resourceType === SOCKET_TYPE;
      if (!socket && !FETCH_TYPES.has(req.resourceType)) return false;
      if (req.webContentsId === undefined || req.frame === null) return false;
      const page = pages.get(req.webContentsId);
      if (!page?.origins || page.frame !== req.frame) return false;
      const origin = requestOrigin(req.url, socket);
      return origin !== null && page.origins.has(origin);
    },
    forget(owner) {
      pages.delete(owner);
    },
  };
}

// ---- Packages from a URL --------------------------------------------------------------------------------------

/** Package size cap: the bundle limit plus room for the manifest, licence, signature and zip headers. */
export const MAX_PACKAGE_BYTES = LIMITS.bundleBytes + 1024 * 1024;
export const MAX_URL_LENGTH = 2048;
export const DOWNLOAD_TIMEOUT_MS = 60_000;
export const MAX_REDIRECTS = 5;

const isLoopbackHost = (host: string): boolean => host === "127.0.0.1" || host === "localhost";

/**
 * The URL when main may download a package from it: https (loopback http only in an unpackaged test run), a host, no
 * user name or password, at most 2048 characters. Returns the normalized URL without its fragment, else null.
 */
export function validateDownloadUrl(value: unknown, allowLoopbackHttp = false): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_URL_LENGTH) return null;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  const ok =
    u.protocol === "https:" ||
    (allowLoopbackHttp && u.protocol === "http:" && isLoopbackHost(u.hostname));
  if (!ok || u.hostname === "" || u.username !== "" || u.password !== "") return null;
  u.hash = "";
  return u.toString();
}

/** A file name for the page to show: the last path segment, reduced to safe characters. */
export function packageName(url: string): string {
  let last = "";
  try {
    const parts = new URL(url).pathname.split("/");
    last = decodeURIComponent(parts[parts.length - 1] ?? "");
  } catch {
    last = "";
  }
  const safe = last
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 100);
  return safe === "" ? "plugin.postapad-plugin" : safe;
}

/** What main shows before a download (plain text; the OS dialog never renders HTML). */
export function downloadQuestion(url: string): { message: string; detail: string } {
  const u = new URL(url);
  const shown = url.length > 300 ? `${url.slice(0, 300)}…` : url;
  return {
    message: `Download a plugin from ${u.host}?`,
    detail: `${shown}\n\nPostapad downloads the file without cookies or saved sign-ins. Before anything is installed, you see the plugin's name, publisher and permissions and decide then.`,
  };
}

export type DownloadFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface DownloadDeps {
  fetch: DownloadFetch;
  /** Asks the user in an OS dialog that the page cannot answer; true to go ahead. */
  confirm(url: string): Promise<boolean>;
  /** Unpackaged test runs only: loopback http servers count as https. */
  allowLoopbackHttp?: boolean;
  timeoutMs?: number;
  maxBytes?: number;
}

const fail = (
  error: Exclude<DesktopPluginDownload, { ok: true }>["error"],
): DesktopPluginDownload => ({
  ok: false,
  error,
});

/** Reads the body up to `max` bytes; null when it is larger (the rest is not read). */
async function readCapped(res: Response, max: number): Promise<Uint8Array | null> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/**
 * Downloads one package: validates the URL, asks the user, then GETs it with redirects followed by hand (each hop
 * must pass the same URL rule, at most five), no cookies or credentials, a time limit for the whole download and a
 * size cap. Only a 200 answer counts.
 */
export async function downloadPackage(
  rawUrl: unknown,
  deps: DownloadDeps,
): Promise<DesktopPluginDownload> {
  const allowLoopback = deps.allowLoopbackHttp === true;
  const url = validateDownloadUrl(rawUrl, allowLoopback);
  if (url === null) return fail("invalid-url");
  if (!(await deps.confirm(url))) return fail("cancelled");
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, deps.timeoutMs ?? DOWNLOAD_TIMEOUT_MS);
  try {
    let current = url;
    for (let hop = 0; ; hop++) {
      const res = await deps.fetch(current, {
        method: "GET",
        redirect: "manual",
        credentials: "omit",
        cache: "no-store",
        headers: {
          Accept: "application/zip, application/octet-stream",
          "User-Agent": "Postapad-desktop",
        },
        signal: controller.signal,
      });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => undefined);
        const location = res.headers.get("location");
        if (location === null || hop >= MAX_REDIRECTS) return fail("http");
        let next: string;
        try {
          next = new URL(location, current).toString();
        } catch {
          return fail("http");
        }
        const checked = validateDownloadUrl(next, allowLoopback);
        if (checked === null) return fail("http");
        current = checked;
        continue;
      }
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        return fail("http");
      }
      const bytes = await readCapped(res, deps.maxBytes ?? MAX_PACKAGE_BYTES);
      if (bytes === null) return fail("too-large");
      return { ok: true, bytes, name: packageName(url) };
    }
  } catch {
    return fail(controller.signal.aborted ? "timeout" : "network");
  } finally {
    clearTimeout(timer);
  }
}
