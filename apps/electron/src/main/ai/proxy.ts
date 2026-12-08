// Scoped HTTP proxy for AI providers. The page asks for a request; main makes it, only to URLs inside the base URL
// that window registered for that provider, and streams head / chunk / end (or error) events back, keyed by the page's
// request id. The stored key replaces the placeholder in headers here and nowhere else; it never leaves this module.
//
// Each window (owner) first declares, once per page load, the origins it may reach (the providers configured when
// the page started; none while AI is off). A base outside that set is refused until the page loads again, so a script
// that runs later in the page cannot open a channel to a new host. This mirrors the web app's startup CSP lock.
//
// A page load is marked in band: the preload's boot message (`pageStarted`) is the first IPC message of every new
// document and travels on the same ordered channel as the page's own calls, so "the first declaration after the
// boot message" is the page's start-up declaration whatever the order of navigation events (did-navigate can reach
// main after the new page's first messages). Without a boot message there is nothing to declare into.
import {
  AI_KEY_PLACEHOLDER,
  AI_LIMITS,
  WEB_SEARCH_PROVIDER_ID,
  checkEndpoint,
  redactSecrets,
  urlInScope,
  type AiErrorKind,
  type AiProxyEvent,
  type AiProxyRequest,
} from "@postapad/core";
import type { KeyRegistry } from "./keys";

export const MAX_BODY_BYTES = 8 * 1024 * 1024;
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export const MAX_URL_LENGTH = 8 * 1024;
/** Upper bound for one proxied request, whatever the renderer does (a hung or vanished renderer must not hold the socket). */
export const HARD_TIMEOUT_MS = 30 * 60 * 1000;
/**
 * At most one origin per provider, plus the opt-in web search server (a reserved provider id, `WEB_SEARCH_PROVIDER_ID`,
 * scoped like a provider to its configured base URL: the search endpoint only, no general fetch). The extra slot is
 * the search server's only: providers together reach at most `MAX_PROVIDER_ORIGINS` origins (checked on configure).
 */
export const MAX_PROVIDER_ORIGINS = AI_LIMITS.providers;
export const MAX_DECLARED_ORIGINS = MAX_PROVIDER_ORIGINS + 1;
const MAX_MESSAGE = 300;

/** Sent by the page but never forwarded: connection handling, framing, identity and cookies are main's business. */
const DROPPED_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-authenticate",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "cookie",
  "cookie2",
  "origin",
  "referer",
  "accept-encoding",
]);

/** The part of `fetch` the proxy uses. */
export type AiFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    redirect: "manual";
    signal: AbortSignal;
  },
) => Promise<{
  status: number;
  headers: { forEach(cb: (value: string, name: string) => void): void };
  body: {
    getReader(): {
      read(): Promise<{ done: boolean; value?: Uint8Array }>;
      cancel(): Promise<void>;
    };
  } | null;
}>;

/** `opener-gone`: a popup whose opener window is closed, crashed or unknown; it is locked to no origin. */
export type DeclareResult = "ok" | "invalid" | "already-declared" | "not-started" | "opener-gone";
export type ConfigureResult = "ok" | "endpoint" | "not-admitted";

export interface AiProxy {
  /**
   * A new document started in the window (its preload's boot message): aborts the old page's requests and drops its
   * declaration and scopes; the next `declare` is this page's one.
   */
  pageStarted(owner: number): void;
  /**
   * Fixes the origins `owner` may reach until its next page starts. Only the first call after `pageStarted` counts;
   * a malformed list locks the owner to no origin at all (so a later call cannot replace it either). Before any
   * `pageStarted` (or after `forgetOwner`) nothing can be declared.
   *
   * A popup is cut down to its opener's declaration. When the opener's page has started but not declared yet (both
   * reload together), the answer waits for the opener's declaration, or for the opener to go (`opener-gone`): the
   * result never depends on which window declares first.
   */
  declare(owner: number, origins: unknown): DeclareResult | Promise<DeclareResult>;
  /** Registers the base URL of a provider for `owner`: the endpoint rules must pass and its origin be declared. */
  configure(owner: number, providerId: string, baseUrl: string): ConfigureResult;
  /** The origin of the provider's base URL registered by `owner`, or null when there is none. */
  originOf(owner: number, providerId: string): string | null;
  request(owner: number, req: AiProxyRequest): void;
  /** Aborts the request when `owner` made it; anything else is ignored. */
  abort(owner: number, id: number): void;
  /** The window is navigating away (or gone): aborts everything it started. Its declaration stays. */
  closeOwner(owner: number): void;
  /**
   * The window or its renderer is gone: aborts its requests and drops its declaration. Nothing can be declared again
   * until a new page starts (`pageStarted`).
   */
  forgetOwner(owner: number): void;
  inFlight(): number;
}

export interface AiProxyDeps {
  fetch: AiFetch;
  keys: Pick<KeyRegistry, "read">;
  emit(owner: number, event: AiProxyEvent): void;
  log?: { error(event: string, fields?: Record<string, unknown>): void };
  /**
   * The window that opened `owner` (a popup), or null for a window main created itself. A popup's declaration is cut
   * down to the origins its opener has declared: the opener can script its same-origin popup, so a popup must never
   * reach more than the opener. Unknown windows get a number no window has (so nothing).
   */
  openerOf?(owner: number): number | null;
  /** Test hook: the hard time bound of one request (default `HARD_TIMEOUT_MS`). */
  hardTimeoutMs?: number;
}

/** True when `url` is a plain http(s) URL inside `base` without dot segments, credentials or a fragment. */
export function urlAllowed(base: string, url: string): boolean {
  if (url.length > MAX_URL_LENGTH || !urlInScope(base, url)) return false;
  if (url.includes("\\") || url.includes("#") || /[\s\p{Cc}]/u.test(url)) return false;
  let parsed: URL;
  let parsedBase: URL;
  try {
    parsed = new URL(url);
    parsedBase = new URL(base);
  } catch {
    return false;
  }
  if (parsed.origin !== parsedBase.origin || parsed.username !== "" || parsed.password !== "")
    return false;
  const afterOrigin = url.slice(parsedBase.origin.length).split("?")[0] ?? "";
  return !afterOrigin.split("/").some((seg) => /^([.]|%2e){1,2}$/i.test(seg));
}

/** Request headers as sent: forbidden ones dropped, names lower-cased, the placeholder replaced by `key`. */
export function buildHeaders(
  headers: Readonly<Record<string, string>>,
  key: string | null,
): { headers: Record<string, string>; needsKey: boolean } {
  const out: Record<string, string> = {};
  let needsKey = false;
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (DROPPED_HEADERS.has(lower)) continue;
    if (value.includes(AI_KEY_PLACEHOLDER)) {
      needsKey = true;
      if (key === null) continue;
      out[lower] = value.split(AI_KEY_PLACEHOLDER).join(key);
    } else {
      out[lower] = value;
    }
  }
  return { headers: out, needsKey };
}

/** Error text safe to show or log: the key and key-shaped tokens removed, control characters flattened, capped. */
export function sanitizeMessage(text: string, key: string | null): string {
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  const clean = redactSecrets(flat, key === null ? [] : [key]);
  return clean.length > MAX_MESSAGE ? `${clean.slice(0, MAX_MESSAGE)}...` : clean;
}

export const REDACTED = "[key]";

/**
 * Removes exactly `key` from streamed text, also when it is split across chunks: the end of a chunk that could be the
 * start of the key is held back until the next chunk (or `flush`) shows it is not. Everything else passes untouched,
 * so model output is never altered by pattern guessing.
 */
export function keyRedactor(key: string | null): { push(text: string): string; flush(): string } {
  if (key === null || key === "") return { push: (t) => t, flush: () => "" };
  let carry = "";
  return {
    push(text) {
      const buf = carry + text;
      let out = "";
      let from = 0;
      for (let at = buf.indexOf(key); at >= 0; at = buf.indexOf(key, from)) {
        out += buf.slice(from, at) + REDACTED;
        from = at + key.length;
      }
      const rest = buf.slice(from);
      // The longest end of `rest` that is a proper start of the key (key characters are printable ASCII, so the cut
      // never splits a surrogate pair).
      let hold = Math.min(key.length - 1, rest.length);
      while (hold > 0 && !key.startsWith(rest.slice(rest.length - hold))) hold--;
      carry = rest.slice(rest.length - hold);
      return out + rest.slice(0, rest.length - hold);
    },
    flush() {
      const rest = carry;
      carry = "";
      return rest;
    },
  };
}

interface Active {
  controller: AbortController;
  aborted: boolean;
}

interface OwnerState {
  readonly origins: ReadonlySet<string>;
  /** Provider id -> normalized base URL and its origin, as this window registered them. */
  readonly scopes: Map<string, { url: string; origin: string }>;
}

/** The declared list when every entry is a bare origin the endpoint rules accept, else null. */
function validOrigins(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length > MAX_DECLARED_ORIGINS) return null;
  const out: string[] = [];
  for (const o of v as unknown[]) {
    if (typeof o !== "string") return null;
    const check = checkEndpoint(o, "desktop");
    if (!check.ok || check.origin !== o || check.url !== o) return null;
    out.push(o);
  }
  return out;
}

export function createAiProxy(deps: AiProxyDeps): AiProxy {
  /** Declared windows. A window in `started` has had its boot message and may declare once. */
  const owners = new Map<number, OwnerState>();
  const started = new Set<number>();
  /** Popups waiting for their opener's declaration: opener -> callbacks run when it declares or goes. */
  const waiting = new Map<number, (() => void)[]>();
  /** Popup -> the token of its pending declaration (a newer page or forgetOwner replaces or removes it). */
  const pending = new Map<number, symbol>();
  const settleWaiters = (opener: number): void => {
    const queue = waiting.get(opener);
    waiting.delete(opener);
    for (const cb of queue ?? []) cb();
  };
  /** Records `owner`'s declaration and answers the popups that waited for it. */
  const setDeclared = (owner: number, origins: readonly string[]): void => {
    owners.set(owner, { origins: new Set(origins), scopes: new Map() });
    settleWaiters(owner);
  };
  /** Sets the popup's declaration from its opener's current one (none when the opener is gone). */
  const capToOpener = (owner: number, list: string[] | null, opener: number): DeclareResult => {
    const allowed = owners.get(opener)?.origins;
    const capped = allowed && list ? list.filter((o) => allowed.has(o)) : [];
    setDeclared(owner, capped);
    if (list === null) return "invalid";
    return allowed ? "ok" : "opener-gone";
  };
  const active = new Map<string, Active>();
  const slot = (owner: number, id: number): string => `${owner}:${id}`;

  const run = async (owner: number, req: AiProxyRequest, state: Active, key: string | null) => {
    const fail = (kind: AiErrorKind, message: string): void => {
      if (state.aborted) return;
      deps.emit(owner, { id: req.id, t: "error", kind, message: sanitizeMessage(message, key) });
    };
    const redact = (s: string): string => (key === null ? s : s.split(key).join(REDACTED));
    const timeout = AbortSignal.timeout(deps.hardTimeoutMs ?? HARD_TIMEOUT_MS);
    try {
      const { headers } = buildHeaders(req.headers, key);
      const res = await deps.fetch(req.url, {
        method: req.method,
        headers,
        ...(req.method === "POST" && req.body !== null ? { body: req.body } : {}),
        redirect: "manual",
        signal: AbortSignal.any([state.controller.signal, timeout]),
      });
      if (state.aborted) return;
      const outHeaders: Record<string, string> = {};
      res.headers.forEach((value, name) => {
        const lower = name.toLowerCase();
        if (lower !== "set-cookie" && lower !== "set-cookie2") outHeaders[lower] = redact(value);
      });
      deps.emit(owner, { id: req.id, t: "head", status: res.status, headers: outHeaders });
      const reader = res.body?.getReader();
      if (reader) {
        const decoder = new TextDecoder("utf-8");
        const redactor = keyRedactor(key);
        const send = (text: string): void => {
          if (text !== "") deps.emit(owner, { id: req.id, t: "chunk", text });
        };
        let total = 0;
        for (;;) {
          const part = await reader.read();
          if (state.aborted) {
            void reader.cancel().catch(() => undefined);
            return;
          }
          if (part.done) break;
          const value = part.value ?? new Uint8Array(0);
          total += value.byteLength;
          if (total > MAX_RESPONSE_BYTES) {
            state.controller.abort();
            void reader.cancel().catch(() => undefined);
            fail("bad-response", "The response is larger than the limit.");
            return;
          }
          send(redactor.push(decoder.decode(value, { stream: true })));
        }
        send(redactor.push(decoder.decode()) + redactor.flush());
      }
      if (!state.aborted) deps.emit(owner, { id: req.id, t: "end" });
    } catch (err) {
      if (timeout.aborted && !state.aborted) {
        state.controller.abort();
        fail("timeout", "The request took too long and was stopped.");
        return;
      }
      const msg = err instanceof Error ? err.message : "request failed";
      const code = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
      fail("network", typeof code === "string" ? `${msg} (${code})` : msg);
    } finally {
      if (active.get(slot(owner, req.id)) === state) active.delete(slot(owner, req.id));
    }
  };

  const closeOwner = (owner: number): void => {
    const prefix = `${owner}:`;
    for (const [k, state] of [...active]) {
      if (!k.startsWith(prefix)) continue;
      state.aborted = true;
      state.controller.abort();
      active.delete(k);
    }
  };

  return {
    pageStarted(owner) {
      closeOwner(owner);
      owners.delete(owner);
      pending.delete(owner);
      started.add(owner);
    },
    declare(owner, origins) {
      if (owners.has(owner) || pending.has(owner)) return "already-declared";
      if (!started.delete(owner)) return "not-started";
      const list = validOrigins(origins);
      const opener = deps.openerOf?.(owner) ?? null;
      if (opener === null) {
        setDeclared(owner, list ?? []);
        return list === null ? "invalid" : "ok";
      }
      // The opener has declared, or is gone: answer now. Its page started (or its own popup declaration is waiting):
      // wait, so a chain of popups (main > groups > note) resolves in order whatever the order of their calls.
      if (owners.has(opener) || !(started.has(opener) || pending.has(opener)))
        return capToOpener(owner, list, opener);
      // The opener's new page has started but not declared yet: wait for it (or for it to go). No timer.
      const token = Symbol("declaration");
      pending.set(owner, token);
      return new Promise<DeclareResult>((resolve) => {
        const queue = waiting.get(opener) ?? [];
        queue.push(() => {
          if (pending.get(owner) !== token) return resolve("not-started"); // the popup reloaded or went meanwhile
          pending.delete(owner);
          resolve(capToOpener(owner, list, opener));
        });
        waiting.set(opener, queue);
      });
    },
    configure(owner, providerId, baseUrl) {
      const check = checkEndpoint(baseUrl, "desktop");
      if (!check.ok) return "endpoint";
      const state = owners.get(owner);
      if (!state?.origins.has(check.origin)) return "not-admitted";
      if (providerId !== WEB_SEARCH_PROVIDER_ID) {
        const used = new Set<string>([check.origin]);
        for (const [id, s] of state.scopes)
          if (id !== providerId && id !== WEB_SEARCH_PROVIDER_ID) used.add(s.origin);
        if (used.size > MAX_PROVIDER_ORIGINS) return "not-admitted";
      }
      state.scopes.set(providerId, { url: check.url, origin: check.origin });
      return "ok";
    },
    originOf: (owner, providerId) => owners.get(owner)?.scopes.get(providerId)?.origin ?? null,
    request(owner, req) {
      const refuse = (kind: AiErrorKind, message: string): void => {
        deps.emit(owner, { id: req.id, t: "error", kind, message });
      };
      if (active.has(slot(owner, req.id))) return refuse("config", "Request id already in use.");
      const scope = owners.get(owner)?.scopes.get(req.providerId);
      if (scope === undefined) return refuse("config", "The provider is not configured.");
      // Before any socket: a URL outside the provider's base never reaches fetch, and no key is read for it.
      if (!urlAllowed(scope.url, req.url)) {
        deps.log?.error("ai-url-refused", { providerId: req.providerId });
        return refuse("config", "The address is outside the provider's endpoint.");
      }
      if (req.body !== null && Buffer.byteLength(req.body, "utf8") > MAX_BODY_BYTES)
        return refuse("context-length", "The request is larger than the limit.");
      const needs = Object.values(req.headers).some((v) => v.includes(AI_KEY_PLACEHOLDER));
      // The key is bound to the origin it was set for: a provider re-pointed elsewhere gets no key until it is set again.
      const key = needs ? deps.keys.read(req.providerId, new URL(req.url).origin) : null;
      if (needs && key === null)
        return refuse("auth", "No key is stored for this provider and address.");
      const state: Active = { controller: new AbortController(), aborted: false };
      active.set(slot(owner, req.id), state);
      void run(owner, req, state, key);
    },
    abort(owner, id) {
      const state = active.get(slot(owner, id));
      if (!state) return;
      state.aborted = true;
      state.controller.abort();
      active.delete(slot(owner, id));
    },
    closeOwner,
    forgetOwner(owner) {
      closeOwner(owner);
      owners.delete(owner);
      started.delete(owner);
      pending.delete(owner);
      settleWaiters(owner); // popups waiting for this window: their opener is gone
    },
    inFlight: () => active.size,
  };
}
