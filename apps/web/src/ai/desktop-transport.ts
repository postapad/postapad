// Desktop transport: the request goes to the main process, which makes it and streams the answer back by request id.
// Main reaches only the origins this page declared once at startup (`declareDesktopAiOrigins`), like the web app's CSP
// connect lock: a provider added later needs a reload. Waits are bounded by the first-byte and idle timeouts
// (AI_NETWORK); a timer only ends a wait, it never orders work.
import { isAgyEnabled } from "./agy-state";
import {
  AI_ERROR_KINDS,
  AI_LIMITS,
  AI_NETWORK,
  SHELL_API,
  WEB_SEARCH_ORIGIN_SHELL_API,
  AiError,
  checkEndpoint,
  isAiAvailable,
  webSearchOrigins,
  type AbortSignalLike,
  type AiErrorKind,
  type AiHttpRequest,
  type AiHttpResponse,
  type AiHttpTransport,
  type AiProxyEvent,
  type AiSettings,
} from "@postapad/core";
import type { DesktopAi } from "../platform";
import { t } from "../i18n";

type Ai = DesktopAi;

const toKind = (k: string): AiErrorKind =>
  (AI_ERROR_KINDS as readonly string[]).includes(k) ? (k as AiErrorKind) : "network";

// ---------------------------------------------------------------------------------------------------------------
// The per-page declaration

let declaration: Promise<void> | null = null;
let declaredOrigins: ReadonlySet<string> | null = null;
/** Main refused this window's declaration because the window that opened it is gone: a reload cannot help. */
let openerGone = false;

/**
 * Origins main may reach for this page: those of the usable HTTP providers while AI is available, else none, plus the
 * opt-in web search server. A shell before `WEB_SEARCH_ORIGIN_SHELL_API` admits one origin per provider only and
 * refuses a longer list outright, so there the search server is left out when the providers already fill it.
 */
export function desktopAiOrigins(ai: AiSettings, shellApi: number = SHELL_API): string[] {
  if (!isAiAvailable(ai, "desktop", isAgyEnabled())) return [];
  const set = new Set<string>();
  for (const p of ai.providers) {
    if (p.kind === "agy-cli") continue;
    const ep = checkEndpoint(p.baseUrl, "desktop");
    if (ep.ok) set.add(ep.origin);
  }
  const roomForSearch = shellApi >= WEB_SEARCH_ORIGIN_SHELL_API || set.size < AI_LIMITS.providers;
  if (roomForSearch) for (const o of webSearchOrigins(ai, "desktop")) set.add(o); // the opt-in web search server
  return [...set].sort();
}

/**
 * Call once at startup, before anything can make an AI request: tells main the origins this page may reach until it
 * loads again (none while AI is off). Later calls return the first declaration.
 */
export function declareDesktopAiOrigins(
  ai: Ai,
  settings: AiSettings,
  shellApi: number = SHELL_API,
): Promise<void> {
  if (declaration) return declaration;
  const origins = desktopAiOrigins(settings, shellApi);
  declaredOrigins = new Set(origins);
  // A refusal leaves main locked to nothing. A window whose opener is closed must be opened again from the main window.
  declaration = ai.declare(origins).catch((err: unknown) => {
    if (String(err).includes("opener-gone")) openerGone = true;
  });
  return declaration;
}

/** True when this page declared its origins at startup and `origin` was not among them: a reload is needed first. */
export function desktopNeedsReloadFor(origin: string): boolean {
  return declaredOrigins !== null && !declaredOrigins.has(origin);
}

/** Resolves once the startup declaration reached main (at once when there is none; main then refuses). */
export const whenDesktopAiDeclared = (): Promise<void> => declaration ?? Promise.resolve();

/** Test hook: forget the declaration. */
export function resetDesktopAiDeclarationForTests(): void {
  declaration = null;
  declaredOrigins = null;
  openerGone = false;
}

// ---------------------------------------------------------------------------------------------------------------
// Transport

/** Request ids are unique in this page across every transport instance, so a rebuilt transport never reuses one. */
let nextRequestId = 1;

export interface DesktopTransportTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const defaultTimers: DesktopTransportTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => {
    clearTimeout(h as ReturnType<typeof setTimeout>);
  },
};

/** A queue the stream's events are pushed into and the body iterator pulls from. */
function chunkQueue() {
  const items: string[] = [];
  let ended = false;
  let failure: AiError | null = null;
  let wake: (() => void) | null = null;
  const poke = (): void => {
    const w = wake;
    wake = null;
    w?.();
  };
  return {
    push(text: string): void {
      items.push(text);
      poke();
    },
    end(): void {
      ended = true;
      poke();
    },
    fail(err: AiError): void {
      failure ??= err;
      poke();
    },
    async *iterate(onDone: () => void): AsyncGenerator<string> {
      try {
        for (;;) {
          const next = items.shift();
          if (next !== undefined) {
            yield next;
          } else if (failure) {
            throw failure;
          } else if (ended) {
            return;
          } else {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
        }
      } finally {
        onDone();
      }
    },
  };
}

const reloadHint = (): string =>
  t(
    "ai.desktop.reloadHint",
    "This address was added after the window opened. Reload the window to use it.",
  );
const openerGoneHint = (): string =>
  t(
    "ai.desktop.openerGone",
    "The window this one was opened from is closed. Open this window again from there to use AI.",
  );

/**
 * `getBase` returns the configured base URL of a provider; it is sent to main (once per change) so main can refuse
 * every URL outside it. No key is involved here.
 */
export function createDesktopTransport(
  ai: Ai,
  getBase: (providerId: string) => string | null,
  opts: { timers?: DesktopTransportTimers } = {},
): AiHttpTransport {
  const timers = opts.timers ?? defaultTimers;
  interface Pending {
    onEvent(ev: AiProxyEvent): void;
  }
  const pending = new Map<number, Pending>();
  const configured = new Map<string, string>();
  let off: (() => void) | null = null;

  const subscribe = (): void => {
    off ??= ai.onEvent((ev) => {
      pending.get(ev.id)?.onEvent(ev);
    });
  };
  const release = (): void => {
    if (pending.size === 0 && off) {
      off();
      off = null;
    }
  };

  return async (req: AiHttpRequest, signal: AbortSignalLike): Promise<AiHttpResponse> => {
    const isAborted = (): boolean => signal.aborted;
    if (isAborted()) throw new AiError("aborted", "Cancelled.");
    const base = getBase(req.providerId);
    if (base === null)
      throw new AiError("config", t("ai.error.noEndpoint", "The provider has no endpoint."));
    const ep = checkEndpoint(base, "desktop");
    if (configured.get(req.providerId) !== base) {
      await whenDesktopAiDeclared();
      try {
        await ai.configure(req.providerId, base);
      } catch (err) {
        throw String(err).includes("not-admitted")
          ? new AiError("config", openerGone ? openerGoneHint() : reloadHint())
          : new AiError(
              "config",
              t("ai.error.endpointNotAllowed", "The endpoint is not allowed on this computer."),
            );
      }
      configured.set(req.providerId, base);
    }
    if (isAborted()) throw new AiError("aborted", "Cancelled.");

    // A local or LAN server may load the model first: it gets the longer first-byte wait.
    const local = ep.ok && ep.scope !== "public";
    const firstByteMs =
      req.timeouts?.firstByteMs ??
      (local ? AI_NETWORK.localFirstByteTimeoutMs : AI_NETWORK.firstByteTimeoutMs);
    // Any bytes count as activity: thinking chunks keep the wait alive just like answer text.
    const idleMs =
      req.timeouts?.idleMs ?? (local ? AI_NETWORK.localIdleTimeoutMs : AI_NETWORK.idleTimeoutMs);
    const id = nextRequestId++;
    const queue = chunkQueue();
    subscribe();
    return new Promise<AiHttpResponse>((resolve, reject) => {
      let timer: unknown = null;
      let gotHead = false;
      let gotChunk = false;
      const clearTimer = (): void => {
        if (timer !== null) timers.clear(timer);
        timer = null;
      };
      const finish = (): void => {
        clearTimer();
        pending.delete(id);
        signal.removeEventListener("abort", onAbort);
        release();
      };
      // Ends the request with `err`: before the head the promise reports it, after it the body iterator does.
      const stop = (err: AiError): void => {
        ai.abort(id);
        queue.fail(err);
        reject(err);
        finish();
      };
      const onAbort = (): void => {
        stop(new AiError("aborted", "Cancelled."));
      };
      const arm = (ms: number): void => {
        clearTimer();
        timer = timers.set(() => {
          timer = null;
          if (!pending.has(id)) return;
          stop(
            gotHead
              ? new AiError(
                  "timeout",
                  t("ai.error.stoppedSending", "The provider stopped sending data."),
                  {
                    afterOutput: gotChunk,
                    wait: { which: "idle", ms: idleMs },
                  },
                )
              : new AiError(
                  "timeout",
                  t("ai.error.noReply", "The provider did not respond in time."),
                  {
                    wait: { which: "first-byte", ms: firstByteMs },
                  },
                ),
          );
        }, ms);
      };
      pending.set(id, {
        onEvent: (ev) => {
          if (ev.t === "head") {
            gotHead = true;
            arm(idleMs);
            resolve({
              status: ev.status,
              headers: ev.headers,
              body: queue.iterate(() => {
                // The consumer stopped early (return/throw): tell main to stop too.
                if (pending.has(id)) {
                  ai.abort(id);
                  finish();
                }
              }),
            });
          } else if (ev.t === "chunk") {
            gotChunk = true;
            arm(idleMs);
            queue.push(ev.text);
          } else if (ev.t === "end") {
            queue.end();
            finish();
          } else {
            const err = new AiError(toKind(ev.kind), ev.message);
            queue.fail(err);
            reject(err);
            finish();
          }
        },
      });
      signal.addEventListener("abort", onAbort);
      arm(firstByteMs);
      ai.request({
        id,
        providerId: req.providerId,
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: req.body,
      });
    });
  };
}
