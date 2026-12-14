// Browser `AiHttpTransport` over fetch: streams decoded text, honours the abort signal and bounds waits with the
// first-byte and idle timeouts (AI_NETWORK). Lives in net/ because it is the only AI module that may use fetch.
// Timers only bound a wait; they never order work. Messages are static text (never the request, so never the key).
import { optionalGlobal } from "../optional-env";
import { t } from "../i18n";
import {
  AI_NETWORK,
  AiError,
  checkEndpoint,
  type AbortSignalLike,
  type AiHttpRequest,
  type AiHttpResponse,
  type AiHttpTransport,
} from "@postapad/core";

export interface AiTransportTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface AiTransportDeps {
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  timers?: AiTransportTimers;
  /** False when the browser knows it is offline (then a failed fetch is `network`, not `blocked`). */
  isOnline?: () => boolean;
}

const defaultTimers: AiTransportTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

const BLOCKED_HINT =
  "The browser refused the request (the server may not allow this app's origin, or the page is blocked from reaching it).";

export function createAiFetchTransport(deps: AiTransportDeps = {}): AiHttpTransport {
  const doFetch = deps.fetch ?? ((input, init) => fetch(input, init));
  const timers = deps.timers ?? defaultTimers;
  const isOnline = deps.isOnline ?? (() => optionalGlobal.navigator?.onLine !== false);

  return async (req: AiHttpRequest, signal: AbortSignalLike): Promise<AiHttpResponse> => {
    if (signal.aborted) throw new AiError("aborted", "Cancelled.");
    const ctrl = new AbortController();
    let timedOut = false;
    const isAborted = (): boolean => signal.aborted;
    const didTimeOut = (): boolean => timedOut;
    let timer: unknown = null;
    const clearTimer = (): void => {
      if (timer !== null) timers.clear(timer);
      timer = null;
    };
    let onTimeout: (() => void) | null = null;
    const arm = (ms: number): void => {
      clearTimer();
      timer = timers.set(() => {
        timedOut = true;
        ctrl.abort();
        onTimeout?.();
      }, ms);
    };
    const onAbort = (): void => ctrl.abort();
    signal.addEventListener("abort", onAbort);
    const cleanup = (): void => {
      clearTimer();
      signal.removeEventListener("abort", onAbort);
    };

    const ep = checkEndpoint(req.url, "web");
    const local = ep.ok && ep.scope !== "public";
    const firstByteMs =
      req.timeouts?.firstByteMs ??
      (local ? AI_NETWORK.localFirstByteTimeoutMs : AI_NETWORK.firstByteTimeoutMs);
    // Any bytes count as activity: thinking chunks keep the wait alive just like answer text.
    const idleMs =
      req.timeouts?.idleMs ?? (local ? AI_NETWORK.localIdleTimeoutMs : AI_NETWORK.idleTimeoutMs);
    arm(firstByteMs);

    let res: Response;
    try {
      res = await doFetch(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        signal: ctrl.signal,
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        cache: "no-store",
      });
    } catch (e) {
      cleanup();
      if (isAborted()) throw new AiError("aborted", "Cancelled.");
      if (didTimeOut()) {
        throw new AiError(
          "timeout",
          t("ai.error.noReply", "The provider did not respond in time."),
          {
            wait: { which: "first-byte", ms: firstByteMs },
          },
        );
      }
      if (e instanceof TypeError) {
        throw isOnline()
          ? new AiError("blocked", BLOCKED_HINT)
          : new AiError("network", t("ai.error.noNetwork", "No network connection."));
      }
      throw new AiError("network", t("ai.error.requestFailed", "The request failed."));
    }
    clearTimer();

    const headers: Record<string, string> = {};
    res.headers.forEach((value, name) => {
      headers[name.toLowerCase()] = value;
    });

    async function* body(): AsyncGenerator<string> {
      const stream: ReadableStream<Uint8Array> | null = res.body;
      if (!stream) {
        cleanup();
        return;
      }
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      onTimeout = () => void reader.cancel().catch(() => undefined); // ends a pending read even if fetch ignores abort
      let gotChunk = false;
      try {
        for (;;) {
          arm(idleMs);
          const { done, value } = await reader.read();
          clearTimer();
          if (didTimeOut()) throw new Error("idle timeout");
          if (done) break;
          gotChunk = true;
          const text = decoder.decode(value, { stream: true });
          if (text !== "") yield text;
        }
        const rest = decoder.decode();
        if (rest !== "") yield rest;
      } catch (e) {
        if (e instanceof AiError) throw e;
        if (signal.aborted) throw new AiError("aborted", "Cancelled.");
        if (didTimeOut()) {
          throw new AiError(
            "timeout",
            t("ai.error.stoppedSending", "The provider stopped sending data."),
            {
              afterOutput: gotChunk,
              wait: { which: "idle", ms: idleMs },
            },
          );
        }
        throw new AiError("network", t("ai.error.interrupted", "The connection was interrupted."), {
          afterOutput: gotChunk,
        });
      } finally {
        cleanup();
        // Releases the connection when the consumer stops early (cancel, error).
        reader.cancel().catch(() => undefined);
      }
    }

    return { status: res.status, headers, body: body() };
  };
}
