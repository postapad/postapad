// AI IPC: key registry (has / set / remove, never a getter), the per-page origin declaration, provider scope, and the
// streamed request proxy. The generic IPC layer has already checked the sender; each handler here checks its arguments
// and acts only for the window it came from. No reply or pushed event ever carries a key.
import type { IpcMainEvent, IpcMainInvokeEvent } from "electron";
import {
  CHANNELS,
  checkEndpoint,
  isAiId,
  type AgyEvent,
  type AgyStatus,
  type AiProxyEvent,
  type AiProxyRequest,
} from "@postapad/core";
import { AGY_MAX_PROMPT_BYTES, type AgyRunner } from "./agy";
import { isValidKey, type KeyRegistry } from "./keys";
import {
  createAiProxy,
  MAX_BODY_BYTES,
  MAX_URL_LENGTH,
  type AiFetch,
  type DeclareResult,
} from "./proxy";

/** The Antigravity CLI as the IPC layer sees it: a runner and the executable choice, both owned by main. */
export interface AgyService {
  /** Built with an `emit` that calls the function given here. */
  attach(emit: (owner: number, event: AgyEvent) => void): AgyRunner;
  status(): Promise<AgyStatus>;
  /** Asks the user (a file picker over the window of `owner`) and remembers a runnable choice. */
  choose(owner: number): Promise<AgyStatus>;
  /** Reads the installed version. */
  check(): Promise<AgyStatus>;
  /** Asks the user (an OS dialog over the window of `owner`) to allow an unchecked version. */
  confirm(owner: number): Promise<AgyStatus>;
}

export interface AiIpcDeps {
  agy: AgyService;
  /** Registers an invoke handler that has already checked its sender. */
  handle(channel: string, fn: (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void;
  /** Registers a send handler that has already checked its sender. */
  listen(channel: string, fn: (e: IpcMainEvent, ...args: unknown[]) => void): void;
  reject(channel: string, rule: string): never;
  oneArg(channel: string, args: unknown[]): unknown;
  keys: KeyRegistry;
  fetch: AiFetch;
  log: { error(event: string, fields?: Record<string, unknown>): void };
  /** The window that opened `owner`, or null for a window main created (see `AiProxyDeps.openerOf`). */
  openerOf?(owner: number): number | null;
}

const MAX_HEADERS = 64;
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const MAX_HEADER_VALUE = 8 * 1024;

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const isRequestId = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 1;

/** The request when it has exactly the expected shape, else null. */
export function validateAiRequest(v: unknown): AiProxyRequest | null {
  if (!isPlain(v)) return null;
  const keys = Object.keys(v).sort().join(",");
  if (keys !== "body,headers,id,method,providerId,url") return null;
  const { id, providerId, method, url, headers, body } = v;
  if (!isRequestId(id) || !isAiId(providerId)) return null;
  if (method !== "GET" && method !== "POST") return null;
  if (typeof url !== "string" || url.length === 0 || url.length > MAX_URL_LENGTH) return null;
  if (!isPlain(headers)) return null;
  const entries = Object.entries(headers);
  if (entries.length > MAX_HEADERS) return null;
  const out: Record<string, string> = {};
  for (const [name, value] of entries) {
    if (!HEADER_NAME_RE.test(name) || typeof value !== "string") return null;
    if (value.length > MAX_HEADER_VALUE || /[\r\n\0]/.test(value)) return null;
    out[name] = value;
  }
  if (body !== null && (typeof body !== "string" || body.length > MAX_BODY_BYTES)) return null;
  if (method === "GET" && body !== null) return null;
  return { id, providerId, method, url, headers: out, body };
}

interface Sender {
  id: number;
  send(channel: string, payload: unknown): void;
  isDestroyed?(): boolean;
  once(event: "destroyed", cb: () => void): unknown;
  on(
    event: "did-start-navigation",
    cb: (details: { isMainFrame: boolean; isSameDocument: boolean }) => void,
  ): unknown;
  on(event: "render-process-gone", cb: () => void): unknown;
}

export interface AiIpc {
  /**
   * The preload's boot message of a new document in `sender`'s top frame. It is the document's first IPC message, so
   * it marks the page load in the same ordered stream as the page's declaration (see `AiProxy.pageStarted`). `trusted`
   * is the sender check of that message; an untrusted boot only drops the old page's state.
   */
  pageStarted(e: { sender: unknown; senderFrame: unknown }, trusted: boolean): void;
}

/** The identity of a frame (render process and frame routing id): a document after a process swap has another. */
function frameKey(frame: unknown): string | null {
  const f = frame as { processId?: unknown; routingId?: unknown } | null;
  return f !== null && typeof f.processId === "number" && typeof f.routingId === "number"
    ? `${String(f.processId)}:${String(f.routingId)}`
    : null;
}

export function registerAiIpc(deps: AiIpcDeps): AiIpc {
  const { handle, listen, reject, oneArg, keys } = deps;
  const senders = new Map<number, Sender>();
  const agy = deps.agy.attach((owner, event) => {
    const s = senders.get(owner);
    if (!s) return;
    try {
      if (s.isDestroyed?.() !== true) s.send(CHANNELS.aiAgyEvent, event);
    } catch {
      /* the window went away between the check and the send */
    }
  });

  /**
   * The frame each window's current page booted in. The declaration, scopes and requests belong to that page: a message
   * from another frame of the window (an old document still unloading in its process after a swap) is refused.
   */
  const bootFrames = new Map<number, string>();
  const fromBootFrame = (e: { sender: { id: number }; senderFrame: unknown }): boolean => {
    const key = frameKey(e.senderFrame);
    return key !== null && bootFrames.get(e.sender.id) === key;
  };

  const proxy = createAiProxy({
    ...(deps.openerOf ? { openerOf: deps.openerOf } : {}),
    fetch: deps.fetch,
    keys,
    log: deps.log,
    emit: (owner, event: AiProxyEvent) => {
      const s = senders.get(owner);
      if (!s) return;
      try {
        if (s.isDestroyed?.() !== true) s.send(CHANNELS.aiEvent, event);
      } catch {
        /* the window went away between the check and the send */
      }
    },
  });

  /**
   * Remembers the window: its requests are aborted when a navigation starts (the declaration stays: a navigation that
   * is then blocked keeps the old page). The declaration is replaced only at the next page's boot message, and dropped
   * with the renderer or the window. No navigation event changes it, so their timing against the page's IPC does not
   * matter.
   */
  const watch = (sender: Sender): void => {
    if (senders.has(sender.id)) return;
    senders.set(sender.id, sender);
    const id = sender.id;
    sender.once("destroyed", () => {
      bootFrames.delete(id);
      proxy.forgetOwner(id);
      agy.closeOwner(id);
      senders.delete(id);
    });
    sender.on("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument) {
        proxy.closeOwner(id);
        agy.closeOwner(id);
      }
    });
    sender.on("render-process-gone", () => {
      bootFrames.delete(id);
      proxy.forgetOwner(id);
      agy.closeOwner(id);
    });
  };

  /** Runs a key registry call; only its reason code reaches the page, never anything derived from the key. */
  const storeCall = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (err) {
      const code = err instanceof Error && /^[a-z-]+$/.test(err.message) ? err.message : "failed";
      deps.log.error("ai-key-store-failed", { code });
      throw new Error(code);
    }
  };

  const providerArg = (channel: string, v: unknown): string =>
    isAiId(v) ? v : reject(channel, "provider-id");

  handle(CHANNELS.aiKeysHas, (_e, ...a) =>
    keys.has(providerArg(CHANNELS.aiKeysHas, oneArg(CHANNELS.aiKeysHas, a))),
  );
  handle(CHANNELS.aiKeysSet, (e, ...a) => {
    if (a.length !== 2) return reject(CHANNELS.aiKeysSet, "two-arguments");
    const id = providerArg(CHANNELS.aiKeysSet, a[0]);
    const key = a[1];
    if (!isValidKey(key)) return reject(CHANNELS.aiKeysSet, "key");
    // The key is bound to the base origin this window configured; without one there is nothing to bind it to.
    const origin = fromBootFrame(e) ? proxy.originOf(e.sender.id, id) : null;
    if (origin === null) throw new Error("not-configured");
    storeCall(() => {
      keys.set(id, key, origin);
    });
  });
  handle(CHANNELS.aiKeysRemove, (e, ...a) => {
    const id = providerArg(CHANNELS.aiKeysRemove, oneArg(CHANNELS.aiKeysRemove, a));
    if (!fromBootFrame(e)) throw new Error("not-started"); // only the window's current page manages keys
    storeCall(() => {
      keys.remove(id);
    });
  });
  handle(CHANNELS.aiDeclare, (e, ...a) => {
    const origins = oneArg(CHANNELS.aiDeclare, a);
    watch(e.sender as unknown as Sender);
    if (!fromBootFrame(e)) return reject(CHANNELS.aiDeclare, "not-started");
    const finish = (res: DeclareResult): void => {
      if (res === "ok") return;
      if (res === "opener-gone") {
        // Not a malformed call: the window that opened this one is closed. The UI says to open it again from there.
        deps.log.error("ai-opener-gone", {});
        throw new Error("opener-gone");
      }
      reject(CHANNELS.aiDeclare, res === "invalid" ? "origins" : res);
    };
    // A popup's answer may wait for its opener's declaration (see `AiProxy.declare`).
    const res = proxy.declare(e.sender.id, origins);
    return res instanceof Promise ? res.then(finish) : finish(res);
  });
  handle(CHANNELS.aiConfigure, (e, ...a) => {
    if (a.length !== 2) return reject(CHANNELS.aiConfigure, "two-arguments");
    const id = providerArg(CHANNELS.aiConfigure, a[0]);
    if (typeof a[1] !== "string") return reject(CHANNELS.aiConfigure, "endpoint");
    // A malformed endpoint is refused as such; a good one from a frame other than the page's own is not admitted.
    const res = fromBootFrame(e)
      ? proxy.configure(e.sender.id, id, a[1])
      : checkEndpoint(a[1], "desktop").ok
        ? "not-admitted"
        : "endpoint";
    if (res === "endpoint") return reject(CHANNELS.aiConfigure, "endpoint");
    if (res === "not-admitted") {
      // Not a malformed call: the page added this endpoint after it loaded (or AI was off then). It needs a reload.
      deps.log.error("ai-origin-not-admitted", { providerId: id });
      throw new Error("not-admitted");
    }
  });

  listen(CHANNELS.aiRequest, (e, ...a) => {
    const raw = a.length === 1 ? a[0] : undefined;
    const req = validateAiRequest(raw);
    if (req === null) {
      deps.log.error("ipc-invalid", { channel: CHANNELS.aiRequest, rule: "request" });
      const id = isPlain(raw) ? raw.id : null;
      if (isRequestId(id)) {
        e.sender.send(CHANNELS.aiEvent, {
          id,
          t: "error",
          kind: "config",
          message: "The request was malformed.",
        } satisfies AiProxyEvent);
      }
      return;
    }
    watch(e.sender as unknown as Sender);
    if (!fromBootFrame(e)) {
      e.sender.send(CHANNELS.aiEvent, {
        id: req.id,
        t: "error",
        kind: "config",
        message: "The provider is not configured.",
      } satisfies AiProxyEvent);
      return;
    }
    proxy.request(e.sender.id, req);
  });
  handle(CHANNELS.aiAgyStatus, (_e, ...a) => {
    if (a.length !== 0) return reject(CHANNELS.aiAgyStatus, "no-arguments");
    return deps.agy.status();
  });
  handle(CHANNELS.aiAgyChoose, (e, ...a) => {
    if (a.length !== 0) return reject(CHANNELS.aiAgyChoose, "no-arguments");
    return deps.agy.choose(e.sender.id);
  });
  handle(CHANNELS.aiAgyCheck, (_e, ...a) => {
    if (a.length !== 0) return reject(CHANNELS.aiAgyCheck, "no-arguments");
    return deps.agy.check();
  });
  handle(CHANNELS.aiAgyConfirm, (e, ...a) => {
    if (a.length !== 0) return reject(CHANNELS.aiAgyConfirm, "no-arguments");
    return deps.agy.confirm(e.sender.id);
  });
  listen(CHANNELS.aiAgyRun, (e, ...a) => {
    const raw = a.length === 1 ? a[0] : undefined;
    const ok =
      isPlain(raw) &&
      Object.keys(raw).sort().join(",") === "id,prompt" &&
      isRequestId(raw.id) &&
      typeof raw.prompt === "string" &&
      raw.prompt.length > 0 &&
      raw.prompt.length <= AGY_MAX_PROMPT_BYTES;
    if (!ok) {
      deps.log.error("ipc-invalid", { channel: CHANNELS.aiAgyRun, rule: "request" });
      const id = isPlain(raw) ? raw.id : null;
      if (isRequestId(id)) {
        e.sender.send(CHANNELS.aiAgyEvent, {
          id,
          t: "error",
          kind: "config",
          message: "The request was malformed.",
        } satisfies AgyEvent);
      }
      return;
    }
    watch(e.sender as unknown as Sender);
    if (!fromBootFrame(e)) {
      e.sender.send(CHANNELS.aiAgyEvent, {
        id: raw.id as number,
        t: "error",
        kind: "config",
        message: "The window's page changed. Try again.",
      } satisfies AgyEvent);
      return;
    }
    agy.run(e.sender.id, { id: raw.id as number, prompt: raw.prompt as string });
  });
  listen(CHANNELS.aiAgyAbort, (e, ...a) => {
    const id = a.length === 1 ? a[0] : null;
    if (!isRequestId(id)) {
      deps.log.error("ipc-invalid", { channel: CHANNELS.aiAgyAbort, rule: "id" });
      return;
    }
    agy.abort(e.sender.id, id);
  });
  listen(CHANNELS.aiAbort, (e, ...a) => {
    const id = a.length === 1 ? a[0] : null;
    if (!isRequestId(id)) {
      deps.log.error("ipc-invalid", { channel: CHANNELS.aiAbort, rule: "id" });
      return;
    }
    proxy.abort(e.sender.id, id);
  });

  return {
    pageStarted(e, trusted) {
      const sender = e.sender as Sender;
      const key = frameKey(e.senderFrame);
      agy.closeOwner(sender.id);
      if (!trusted || key === null) {
        bootFrames.delete(sender.id);
        proxy.forgetOwner(sender.id);
        return;
      }
      watch(sender);
      bootFrames.set(sender.id, key);
      proxy.pageStarted(sender.id);
    },
  };
}
