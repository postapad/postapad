// Plugin support in main (docs/DESKTOP.md section 17). No Electron imports: unit-tested on its own.
//
// - Safe mode: `--safe-mode` on the command line opens the app page with the web app's own safe-mode address, so the
//   page itself takes the plugin sources out of its policy before anything can create a plugin frame. Main never
//   hands argv to a page.
// - Network grants: the main window's page declares, once per page load, the origins granted to enabled plugins.
//   Plugin traffic leaves the page through its net frame (a hidden, script-less child frame, `/plugin-net.html`); the
//   request filter admits a fetch or socket only from that frame, to a granted origin. After the declaration the list
//   grows only through `grant`, which main calls after its own OS dialog said yes, and shrinks through `narrow`.
// - Packages from a URL: main asks the user, then downloads over https with no cookies, a size cap and a time limit.
//   The bytes go back to the page, which verifies them like a file the user picked.
import { isNetOrigin, LIMITS, SAFE_MODE_FLAG, SAFE_MODE_QUERY } from "@postapad/plugin-api";
import type { DesktopPluginDownload, DesktopNetRequest } from "@postapad/core";
import { NET_FRAME_PATH } from "../../../web/csp";
import { APP_HOST, isAppOrigin } from "./routing";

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

/** The key of a frame's parent frame (same format as `frameKeyOf`), or null for a top frame or an unknown frame. */
export function frameParentKeyOf(frame: unknown): string | null {
  try {
    return frameKeyOf((frame as { parent?: unknown } | null | undefined)?.parent ?? null);
  } catch {
    return null;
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

/** Request types a net frame's `fetch` (and its CORS preflight) can have in the request filter. */
const FETCH_TYPES = new Set(["xhr", "other"]);
/** Request type of a page's WebSocket (plugin `net.socket`). */
const SOCKET_TYPE = "webSocket";

export type DeclareNetResult =
  "ok" | "invalid" | "already-declared" | "not-started" | "not-main-window";

export type GrantNetResult = "ok" | "invalid" | "not-started" | "not-main-window";
export type NarrowNetResult = GrantNetResult;

export interface PluginNetRequest {
  url: string;
  resourceType: string;
  /** The window (web contents id) of the request, if known. */
  webContentsId: number | undefined;
  /** The requesting frame as `processId:routingId`, or null when unknown (navigated, destroyed, browser-made). */
  frame: string | null;
  /** That frame's parent (same format), or null when it is a top frame or unknown. */
  parent: string | null;
  /** That frame's document URL, or null when unknown. */
  frameUrl: string | null;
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
  /**
   * True when the request filter must let this request through: a fetch or socket of the net frame (a child of the
   * declaring top frame, document `/plugin-net.html` on the app origin) to a declared origin. A top-frame request of
   * the page itself is never admitted.
   */
  admits(req: PluginNetRequest): boolean;
  /**
   * Adds one origin after main's dialog said yes. Only the declaring top frame of the main window; the page must have
   * declared (a page that has not stays at "not-started": nothing is granted before the load-time declaration).
   */
  grant(
    owner: number,
    frame: string | null,
    isMainWindow: boolean,
    origin: string,
    /** The `page` of `canGrant` taken before the dialog: a page that started since gets nothing. */
    page?: number,
  ): GrantNetResult;
  /**
   * Whether this frame may be granted something now (checked before main shows its dialog). `page` numbers the
   * document that declared, so a grant can be tied to it even when a reload keeps the frame's keys.
   */
  canGrant(
    owner: number,
    frame: string | null,
    isMainWindow: boolean,
  ): { ok: true; page: number } | { ok: false; rule: GrantNetResult };
  /** Takes origins out: keeps only those of the current list that `origins` also names (never adds). */
  narrow(
    owner: number,
    frame: string | null,
    isMainWindow: boolean,
    origins: unknown,
  ): NarrowNetResult;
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

/** True for the net frame's document: `app://postapad/plugin-net.html`, no query (a fragment cannot matter). */
export function isNetFrameUrl(url: string): boolean {
  if (!isAppOrigin(url)) return false;
  try {
    const u = new URL(url);
    return u.host === APP_HOST && u.pathname === NET_FRAME_PATH && u.search === "";
  } catch {
    return false;
  }
}

export function createPluginNet(): PluginNet {
  const pages = new Map<
    number,
    { frame: string; origins: ReadonlySet<string> | null; page: number }
  >();
  let pageCount = 0;
  return {
    pageStarted(owner, frame) {
      if (frame === null) pages.delete(owner);
      else pages.set(owner, { frame, origins: null, page: ++pageCount });
    },
    canGrant(owner, frame, isMainWindow) {
      const page = pages.get(owner);
      if (!page || frame === null || page.frame !== frame || page.origins === null)
        return { ok: false, rule: "not-started" };
      if (!isMainWindow) return { ok: false, rule: "not-main-window" };
      return { ok: true, page: page.page };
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
    grant(owner, frame, isMainWindow, origin, pageNumber) {
      const page = pages.get(owner);
      if (!page || frame === null || page.frame !== frame || page.origins === null)
        return "not-started";
      if (pageNumber !== undefined && page.page !== pageNumber) return "not-started";
      if (!isMainWindow) return "not-main-window";
      const list = validateNetOrigins([origin]);
      if (list === null || list.length !== 1) return "invalid";
      page.origins = new Set([...page.origins, ...list]);
      return "ok";
    },
    narrow(owner, frame, isMainWindow, origins) {
      const page = pages.get(owner);
      if (!page || frame === null || page.frame !== frame || page.origins === null)
        return "not-started";
      if (!isMainWindow) return "not-main-window";
      const list = validateNetOrigins(origins);
      if (list === null) return "invalid";
      const keep = new Set(list);
      page.origins = new Set([...page.origins].filter((o) => keep.has(o)));
      return "ok";
    },
    admits(req) {
      const socket = req.resourceType === SOCKET_TYPE;
      if (!socket && !FETCH_TYPES.has(req.resourceType)) return false;
      if (req.webContentsId === undefined || req.frame === null || req.parent === null)
        return false;
      const page = pages.get(req.webContentsId);
      if (!page?.origins || page.frame !== req.parent) return false;
      if (req.frameUrl === null || !isNetFrameUrl(req.frameUrl)) return false;
      const origin = requestOrigin(req.url, socket);
      return origin !== null && page.origins.has(origin);
    },
    forget(owner) {
      pages.delete(owner);
    },
  };
}

// ---- A grant made after the page loaded ------------------------------------------------------------------------

/** Why the page asks (one slot of a plugin, or a plugin's manifest origins when it is enabled or installed). */
export const NET_REQUEST_KINDS = ["slot", "enable"] as const;

const MAX_LABEL = 100;

/** A request as main accepts it: exact keys, a valid origin, short plain strings, `replaces` an origin or null. */
export function validateNetRequest(value: unknown): DesktopNetRequest | null {
  if (typeof value !== "object" || value === null) return null;
  const o = value as Record<string, unknown>;
  const keys = Object.keys(o);
  const want = ["origin", "plugin", "label", "replaces", "kind"];
  if (keys.length !== want.length || !want.every((k) => keys.includes(k))) return null;
  const origin = validateNetOrigins([o.origin]);
  if (origin?.length !== 1) return null;
  const { plugin, label, replaces, kind } = o;
  if (typeof plugin !== "string" || plugin.length < 1 || plugin.length > MAX_LABEL) return null;
  if (typeof label !== "string" || label.length > MAX_LABEL) return null;
  if (kind !== "slot" && kind !== "enable") return null;
  let rep: string | null = null;
  if (replaces !== null) {
    const r = validateNetOrigins([replaces]);
    if (r?.length !== 1) return null;
    rep = r[0] ?? null;
  }
  return { origin: origin[0] ?? "", plugin, label, replaces: rep, kind };
}

// eslint-disable-next-line no-control-regex -- stripping control characters is the point
const CONTROL = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g;

/**
 * What main shows before a grant (plain text; the OS dialog never renders HTML). The origin is written exactly, in
 * its own line; the plugin's name and label are the page's words and are shown as such, control and bidi characters
 * removed so they cannot reorder or hide the origin.
 */
export function netQuestion(req: DesktopNetRequest): { message: string; detail: string } {
  const clean = (t: string): string => t.replace(CONTROL, " ").trim();
  // The name is the page's word: no quotes (they could close the headline early) and short, and the exact origin is
  // in the headline itself, so the name cannot point at another address.
  const name = clean(req.plugin)
    .replace(/["\u201c\u201d]/g, "'")
    .slice(0, 64);
  const lines = [
    req.origin,
    "",
    req.label === "" ? "" : `Purpose given by the plugin: ${clean(req.label)}`,
    req.replaces === null ? "" : `This replaces: ${req.replaces}`,
    "",
    "The plugin can send and receive data with this address until you remove it in the plugin's settings. Allow only if you trust it.",
  ].filter((l, i, a) => l !== "" || (i > 0 && a[i - 1] !== ""));
  return {
    message: `Allow the plugin "${name}" to connect to ${req.origin}?`,
    detail: lines.join("\n"),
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
