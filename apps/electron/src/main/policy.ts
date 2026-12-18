// Pure decision functions for the shell's guards. No Electron imports: unit-tested on their own.
import { EMBED_FRAME_ORIGINS } from "../../../web/csp";
import { isNetFrameUrl } from "./plugins";
import { isAppOrigin } from "./routing";
import type { BackendRequest, SaveFileRequest, SaveKind } from "@postapad/core";

export type WindowOpenDecision =
  | { action: "allow-app-window"; kind: AppWindowKind }
  | { action: "external"; url: string }
  | { action: "deny" };

/** The app's own secondary windows (`?view=`): a note, an attachment, the AI panel, a pane (the group view), the debug log. */
const APP_WINDOW_KINDS = ["note", "attachment", "ai", "pane", "debug"] as const;
export type AppWindowKind = (typeof APP_WINDOW_KINDS)[number];
const isAppWindowKind = (v: string | null): v is AppWindowKind =>
  v !== null && (APP_WINDOW_KINDS as readonly string[]).includes(v);

/** Table of "new windows": the app's note/attachment/AI panel windows, http(s)/mailto to the browser, else denied. */
export function decideWindowOpen(url: string): WindowOpenDecision {
  if (isAppOrigin(url)) {
    try {
      const u = new URL(url);
      const view = u.searchParams.get("view");
      if (u.pathname === "/" && isAppWindowKind(view)) {
        return { action: "allow-app-window", kind: view };
      }
    } catch {
      /* fall through to deny */
    }
    return { action: "deny" };
  }
  const external = validateOpenExternal(url);
  return external ? { action: "external", url: external } : { action: "deny" };
}

/**
 * Top-frame navigation: only the app page itself (`app://postapad/`, any query or hash). A page could otherwise send a
 * window it opened (same origin, so scriptable) to an app file without the app's code, such as a licence text: that
 * document still gets the desktop API, and the opener could drive it before any start-up code of the app ran.
 */
export function isNavigationAllowed(url: string): boolean {
  if (!isAppOrigin(url)) return false;
  try {
    return new URL(url).pathname === "/";
  } catch {
    return false;
  }
}

/**
 * Subframe navigation: a plugin frame's own `srcdoc` document, an https embed origin, or the net frame
 * (`app://postapad/plugin-net.html`) when the page's top frame starts it in a main window (`initiator`, with
 * `mainWindow` from main's own bookkeeping). Nothing else, the app's own pages included: a plugin may navigate its
 * sandboxed frame, and an app page loaded there would run the app's code next to the plugin (the page's CSP refuses
 * that too; this is the second layer). A plugin frame that navigates itself to the net frame stays blocked: its
 * initiator is not a top frame.
 */
export function isFrameNavigationAllowed(
  url: string,
  initiator: RequestFrame | null = null,
  mainWindow = false,
): boolean {
  if (url === "about:srcdoc") return true;
  if (isNetFrameUrl(url)) return mainWindow && isAppDocumentFrame(initiator);
  try {
    const u = new URL(url);
    return u.protocol === "https:" && (EMBED_FRAME_ORIGINS as readonly string[]).includes(u.origin);
  } catch {
    return false;
  }
}

/** Scheme only, for logging (never the URL). */
export function schemeOf(url: string): string {
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(url);
  return m?.[1]?.toLowerCase() ?? "unknown";
}

const MAX_EXTERNAL_URL = 8 * 1024;

/** Returns the URL when it may be handed to the OS, otherwise null. */
export function validateOpenExternal(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_EXTERNAL_URL)
    return null;
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:" && u.protocol !== "mailto:") return null;
  if (u.username !== "" || u.password !== "") return null;
  if (u.protocol !== "mailto:" && u.hostname === "") return null;
  return value;
}

const ALLOWED_PERMISSIONS_APP = new Set(["clipboard-sanitized-write", "fullscreen"]);

/**
 * Permission requests: clipboard write and fullscreen for the app, fullscreen for embed origins, the camera (video
 * only, never audio) for the app, else deny. `mediaTypes` is what the request asks for (`details.mediaTypes` of the
 * request handler, or the single `details.mediaType` of the check handler); `media` without exactly video is denied.
 */
export function isPermissionAllowed(
  permission: string,
  requestingUrl: string,
  mediaTypes: readonly string[] = [],
): boolean {
  if (permission === "media") {
    return (
      isAppOrigin(requestingUrl) && mediaTypes.length > 0 && mediaTypes.every((m) => m === "video")
    );
  }
  if (!ALLOWED_PERMISSIONS_APP.has(permission)) return false;
  if (isAppOrigin(requestingUrl)) return true;
  if (permission !== "fullscreen") return false;
  try {
    return (EMBED_FRAME_ORIGINS as readonly string[]).includes(new URL(requestingUrl).origin);
  } catch {
    return false;
  }
}

// ws:/wss: are handled before this table (app documents only), the rest by scheme.
const NETWORK_OK_SCHEMES = new Set(["app:", "blob:", "data:", "devtools:", "https:"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);

/** What the filter knows about the frame that made a request: its document URL and whether it is a top frame. */
export interface RequestFrame {
  url: string;
  top: boolean;
  /** True when the frame's parent is a top frame showing the app page (read from the parent frame). */
  parentIsApp?: boolean;
}

/**
 * The requesting frame of a webRequest listener (`details.frame`, a WebFrameMain), read defensively: null when there
 * is none (a worker, a request the browser started) or the frame is already gone (its getters throw).
 */
export function requestFrameOf(frame: unknown): RequestFrame | null {
  try {
    const f = frame as { url?: unknown; parent?: unknown } | null | undefined;
    if (!f || typeof f.url !== "string") return null;
    const top = f.parent === null;
    // The parent is read on its own: a parent that is gone (its getters throw) must not make the frame unknown (null
    // passes the net frame rule); the frame stays known and simply has no app parent.
    let parentIsApp = false;
    try {
      const p = f.parent as { url?: unknown; parent?: unknown } | null | undefined;
      parentIsApp =
        !!p && typeof p.url === "string" && p.parent === null && isNavigationAllowed(p.url);
    } catch {
      parentIsApp = false;
    }
    return { url: f.url, top, ...(parentIsApp ? { parentIsApp } : {}) };
  } catch {
    return null;
  }
}

/**
 * True when the frame is one of the app's own documents: the app page (`/`) in a top frame. Plugin frames
 * (`about:srcdoc`), embed players (https) and any frame the filter cannot identify are not.
 */
function isAppDocumentFrame(frame: RequestFrame | null | undefined): boolean {
  return !!frame && frame.top && isNavigationAllowed(frame.url);
}

/** Defence in depth on the default session: true means cancel the request. */
export function shouldCancelRequest(req: {
  url: string;
  resourceType: string;
  referrer: string;
  frame?: RequestFrame | null;
}): boolean {
  let u: URL;
  try {
    u = new URL(req.url);
  } catch {
    return true;
  }
  // WebSockets: the sharing relay (wss:) or a local development relay (ws: to loopback only), and only from the app's
  // own documents, whose CSP and connect lock narrow them to the relays the user enabled. Never from an embed player
  // or a plugin frame (their content is not under the page's CSP), nor when the frame is unknown.
  if (u.protocol === "ws:" || u.protocol === "wss:") {
    if (!isAppDocumentFrame(req.frame)) return true;
    return u.protocol === "ws:" && !LOOPBACK_HOSTS.has(u.hostname);
  }
  if (!NETWORK_OK_SCHEMES.has(u.protocol)) return true;
  // A window's document is only ever the app page `/`. Another path, reached by `history.pushState` and a reload or a
  // history step (no will-navigate for those), would be an app-origin page with the desktop API but without the
  // app's start-up code. (The app:// handler cannot tell documents apart: no fetch metadata for this scheme.)
  if (u.protocol === "app:" && req.resourceType === "mainFrame") return u.pathname !== "/";
  // No app file is a frame's document except the net frame. The navigation rule (initiator = a main window's top
  // frame) is the authority; here the request must also not come from a known plugin or embed frame. On CI Electron
  // reports the new frame itself (still its empty initial document, url "") with the app page as its parent: that and
  // the app page itself, the frame at the net frame URL, or no frame at all pass. Anything else (about:srcdoc, an
  // https frame, an empty frame under a non-app parent) does not.
  if (u.protocol === "app:" && req.resourceType === "subFrame") {
    if (!isNetFrameUrl(req.url)) return true;
    const f = req.frame;
    if (f === null || f === undefined) return false;
    if (isAppDocumentFrame(f) || isNetFrameUrl(f.url)) return false;
    return !(!f.top && f.url === "" && f.parentIsApp === true);
  }
  if (u.protocol !== "https:") return false;
  if (req.resourceType === "mainFrame") return true;
  const embeds = EMBED_FRAME_ORIGINS as readonly string[];
  if (req.resourceType === "subFrame") return !embeds.includes(u.origin);
  // Resources of a player inside an embed frame: only while the request comes from an embed origin.
  try {
    return !embeds.includes(new URL(req.referrer).origin);
  } catch {
    return true;
  }
}

/** Downloads: blob:app://postapad/... URLs, or data: URLs started by a page of the app origin. */
export function isDownloadAllowed(url: string, initiatorUrl = ""): boolean {
  if (url.startsWith("data:")) return isAppOrigin(initiatorUrl);
  return url.startsWith("blob:") && isAppOrigin(url.slice("blob:".length));
}

// ---- IPC argument validation -------------------------------------------------------------------------------

const SAVE_KINDS: readonly SaveKind[] = ["zip", "md", "pdf", "json", "tex", "age"];
const MAX_SAVE_BYTES = 512 * 1024 * 1024;
// eslint-disable-next-line no-control-regex -- rejecting control characters is the point
const BAD_FILE_NAME = /[/\\:*?"<>|\u0000-\u001f\u007f]/;

export function validateSaveFile(value: unknown): SaveFileRequest | null {
  if (typeof value !== "object" || value === null) return null;
  const o = value as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length !== 3 || !["suggestedName", "bytes", "kind"].every((k) => keys.includes(k)))
    return null;
  const { suggestedName, bytes, kind } = o;
  if (typeof suggestedName !== "string" || suggestedName.length < 1 || suggestedName.length > 200)
    return null;
  if (BAD_FILE_NAME.test(suggestedName) || suggestedName === "." || suggestedName === "..")
    return null;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_SAVE_BYTES) return null;
  if (typeof kind !== "string" || !(SAVE_KINDS as readonly string[]).includes(kind)) return null;
  return { suggestedName, bytes, kind: kind as SaveKind };
}

export function validateVaultId(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : null;
}

/** ULID: 26 Crockford base32 characters, any case. */
export function validateUlid(value: unknown): string | null {
  return typeof value === "string" && /^[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26}$/.test(value)
    ? value
    : null;
}

/** Shape check only (exactly id, method, params; id a safe integer >= 1). Method and params are the sidecar layer's. */
export function validateRequestEnvelope(value: unknown): BackendRequest | null {
  if (typeof value !== "object" || value === null) return null;
  const o = value as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length !== 3 || !["id", "method", "params"].every((k) => keys.includes(k))) return null;
  const { id, method, params } = o;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) return null;
  if (typeof method !== "string" || method.length === 0 || method.length > 64) return null;
  return { id, method, params };
}

/** The start-up screen main loads before the vault is open (index.ts `STARTING_URL`): a static data: page. */
export const STARTING_PAGE_PREFIX = "data:text/html;charset=utf-8,";

/**
 * What main does with the preload's one boot message. The sandboxed preload also runs on the start-up screen,
 * which is not the app origin: it gets the same refusal (`null`, nothing declared) as any foreign page, but this
 * expected case is not logged as a rejected sender.
 */
export function bootDecision(s: {
  senderUrl: string;
  isTopFrame: boolean;
  knownWindow: boolean;
  argCount: number;
}): "accept" | "startup-page" | "reject" {
  if (s.argCount !== 0) return "reject";
  // An empty URL is a frame that has not committed yet: treated as the app page, as before.
  const url = s.senderUrl === "" ? "app://postapad/" : s.senderUrl;
  if (isTrustedSender({ senderUrl: url, isTopFrame: s.isTopFrame, knownWindow: s.knownWindow }))
    return "accept";
  if (s.knownWindow && s.isTopFrame && s.senderUrl.startsWith(STARTING_PAGE_PREFIX))
    return "startup-page";
  return "reject";
}

/** Sender check for every IPC handler: the top frame of a window main created, on the app origin. */
export function isTrustedSender(s: {
  senderUrl: string;
  isTopFrame: boolean;
  knownWindow: boolean;
}): boolean {
  return s.knownWindow && s.isTopFrame && isAppOrigin(s.senderUrl);
}
