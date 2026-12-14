// The gate between the plugin broker and the network (lint bans network APIs outside net/). Plugin traffic does not
// leave the app page: it is made by a hidden, same-origin, script-less net frame (csp.ts NET_FRAME_DIRECTIVES) whose
// own policy lists exactly the origins granted at that moment, so the frame's policy, not the page's, is the browser's
// gate. A new grant makes a new frame (an "epoch") with the wider list; epochs whose list no longer matches take no new
// requests and are removed when idle. This is the only place that touches a frame's `fetch` or `WebSocket`.
// Ordering never depends on a timer: the lock is inserted on the frame's `load` event, after the frame is verified.
import { originOf, socketOrigin } from "@postapad/plugin-api";
import { NET_FRAME_FILE, netFrameLockPolicy } from "../../csp";
import type { SocketLike } from "../plugins/broker";
import { connectFormsOf } from "../plugins/net-origins";

export type NetGateErrorCode = "unavailable" | "failed" | "too-large";

/** A request the gate could not route or complete. The broker maps the code to its own failure kinds. */
export class NetGateError extends Error {
  constructor(
    readonly code: NetGateErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "NetGateError";
  }
}

/** What the gate reads off a loaded frame to check it is the net page and nothing else. */
export interface NetFrameIdentity {
  origin: string;
  /** `data-postapad` of the document element. */
  marker: string | null;
  pathname: string;
}

/** One net frame (a real iframe, or a test's fake). The only object whose realm differs from the page's. */
export interface NetFrameHandle {
  /** Settles when the frame's document has loaded; rejects when it could not. */
  readonly loaded: Promise<void>;
  inspect(): NetFrameIdentity;
  /** Adds the second policy (netFrameLockPolicy) to the loaded document. */
  lock(policy: string): void;
  /** `fetch` of the frame's realm. */
  fetch(url: string, init: RequestInit): Promise<Response>;
  /** `new WebSocket(...)` of the frame's realm. */
  openSocket(url: string, protocols: readonly string[]): SocketLike;
  remove(): void;
}

export type NetFrameFactory = () => NetFrameHandle;

export interface NetGateOptions {
  factory: NetFrameFactory;
  /** Granted origins of running plugins now (https, or http on this machine); late-bound, read on every decision. */
  origins: () => readonly string[];
  /** `location.origin` of the page: the frame must report it. */
  pageOrigin: string;
  /** Path the frame must be at (default: the build's net page). */
  path?: string;
}

type EpochState = "loading" | "ready" | "draining" | "failed";

interface Epoch {
  readonly id: number;
  readonly admitted: readonly string[];
  readonly handle: NetFrameHandle;
  state: EpochState;
  /** Resolves when the frame is verified and locked; rejects when it failed. */
  readonly ready: Promise<void>;
  /** Requests and sockets that hold the frame (including ones still waiting for it to load). */
  holds: number;
  removed: boolean;
  /** Controllers of in-flight fetches, by origin, so `revoke` can abort them. */
  readonly aborts: Set<{ origin: string; abort: () => void }>;
}

const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);
const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

export class NetGate {
  private readonly epochs: Epoch[] = [];
  private nextId = 1;
  private disposed = false;

  constructor(private readonly opts: NetGateOptions) {}

  /** The lists the live epochs hold, newest last, with their state (tests and diagnostics; no origins are logged). */
  epochStates(): { admitted: readonly string[]; state: EpochState; holds: number }[] {
    return this.epochs.map((e) => ({ admitted: e.admitted, state: e.state, holds: e.holds }));
  }

  /** The granted origins' fetch and socket forms now. */
  private expanded(): string[] {
    return connectFormsOf(this.opts.origins());
  }

  /** Call on every loader change: marks stale epochs draining and removes idle ones. */
  refresh(): void {
    const now = this.expanded();
    for (const e of this.epochs) {
      if ((e.state === "ready" || e.state === "loading") && !sameList(e.admitted, now))
        e.state = "draining";
    }
    this.sweep();
  }

  /**
   * Resolves once an epoch that admits `origin` is ready (making one when none is). Rejects with `unavailable` when
   * the origin is not granted now or the frame fails. The grant is usable when this resolves.
   */
  async ensure(origin: string): Promise<void> {
    const epoch = this.acquire(origin);
    try {
      await epoch.ready;
    } catch {
      throw new NetGateError("unavailable", "network frame failed");
    } finally {
      this.release(epoch);
    }
  }

  /** `fetch` through the frame whose policy admits the URL's origin. The body is read in full, capped at maxBytes. */
  async fetch(url: string, init: RequestInit, maxBytes: number): Promise<Response> {
    const origin = originOf(url);
    if (!origin) throw new NetGateError("unavailable", "not a network address");
    const epoch = this.acquire(origin);
    const ctl = new AbortController();
    const aborted = (): boolean => ctl.signal.aborted;
    const entry = { origin, abort: () => ctl.abort() };
    epoch.aborts.add(entry);
    const outer = init.signal;
    const onOuterAbort = (): void => ctl.abort();
    if (outer) {
      if (outer.aborted) ctl.abort();
      else outer.addEventListener("abort", onOuterAbort, { once: true });
    }
    try {
      try {
        await epoch.ready;
      } catch {
        throw new NetGateError("unavailable", "network frame failed");
      }
      if (ctl.signal.aborted) throw new NetGateError("failed", "aborted");
      let res: Response;
      try {
        res = await epoch.handle.fetch(url, { ...init, signal: ctl.signal });
      } catch {
        throw new NetGateError("failed", aborted() ? "aborted" : "network error");
      }
      if (res.url && originOf(res.url) !== origin) {
        void res.body?.cancel();
        throw new NetGateError("failed", "redirected to another origin");
      }
      // Everything that crosses back is copied into the page's realm: bytes, header pairs, status.
      const bytes = await readCapped(res, maxBytes, ctl.signal);
      const headers: [string, string][] = [];
      res.headers.forEach((v, k) => {
        headers.push([k, v]);
      });
      return new Response(NULL_BODY_STATUS.has(res.status) ? null : bytes, {
        status: res.status,
        headers,
      });
    } finally {
      outer?.removeEventListener("abort", onOuterAbort);
      epoch.aborts.delete(entry);
      this.release(epoch);
    }
  }

  /** A WebSocket made by the frame whose policy admits the URL's origin, in the shape the broker expects. */
  async openSocket(url: string, protocols: readonly string[]): Promise<SocketLike> {
    const origin = socketOrigin(url);
    if (!origin) throw new NetGateError("unavailable", "not a socket address a plugin may use");
    const epoch = this.acquire(origin);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.release(epoch);
    };
    try {
      try {
        await epoch.ready;
      } catch {
        throw new NetGateError("unavailable", "network frame failed");
      }
      const ws = epoch.handle.openSocket(url, protocols);
      ws.binaryType = "arraybuffer";
      return wrapSocket(ws, release);
    } catch (e) {
      release();
      throw e;
    }
  }

  /** The origin is no longer granted: in-flight fetches to it end now, in every epoch. New requests need a grant. */
  revoke(origin: string): void {
    for (const e of this.epochs) for (const a of [...e.aborts]) if (a.origin === origin) a.abort();
    this.refresh();
  }

  /** Removes every frame (page unload, tests). */
  dispose(): void {
    this.disposed = true;
    for (const e of this.epochs.splice(0)) this.remove(e);
  }

  private acquire(origin: string): Epoch {
    if (this.disposed) throw new NetGateError("unavailable", "network closed");
    const form = origin.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
    // Newest epoch that is ready or loading and admits the origin.
    for (let i = this.epochs.length - 1; i >= 0; i--) {
      const e = this.epochs[i]!;
      if ((e.state === "ready" || e.state === "loading") && e.admitted.includes(origin)) {
        e.holds++;
        return e;
      }
    }
    const now = this.expanded();
    // A request for an origin that is not granted now never gets a frame (the frame's lock would be a widening).
    if (!now.includes(origin) && !now.includes(form))
      throw new NetGateError("unavailable", "origin not granted");
    const e = this.create(now);
    e.holds++;
    return e;
  }

  private release(e: Epoch): void {
    e.holds--;
    this.sweep();
  }

  /** Removes draining epochs with nothing in flight, and failed ones. */
  private sweep(): void {
    for (const e of [...this.epochs]) {
      if (e.state === "failed" || (e.state === "draining" && e.holds === 0)) this.remove(e);
    }
  }

  private remove(e: Epoch): void {
    if (e.removed) return;
    e.removed = true;
    const i = this.epochs.indexOf(e);
    if (i >= 0) this.epochs.splice(i, 1);
    try {
      e.handle.remove();
    } catch {
      /* already gone */
    }
  }

  private create(admitted: readonly string[]): Epoch {
    const handle = this.opts.factory();
    const path = this.opts.path ?? `/${NET_FRAME_FILE}`;
    const epoch: Epoch = {
      id: this.nextId++,
      admitted,
      handle,
      state: "loading",
      holds: 0,
      removed: false,
      aborts: new Set(),
      ready: Promise.resolve(),
    };
    // On the frame's load event: verify it is the net page, then lock it to the list. Nothing is requested before.
    const ready = handle.loaded.then(() => {
      const id = handle.inspect();
      if (id.origin !== this.opts.pageOrigin || id.marker !== "net-frame" || id.pathname !== path)
        throw new Error("not the net frame");
      handle.lock(netFrameLockPolicy(admitted));
      if (epoch.state === "loading") epoch.state = "ready";
    });
    const settled = ready.catch((e: unknown) => {
      epoch.state = "failed";
      this.sweep();
      throw e;
    });
    // A failure with nobody waiting must not surface as an unhandled rejection.
    settled.catch(() => undefined);
    (epoch as { ready: Promise<void> }).ready = settled;
    this.epochs.push(epoch);
    return epoch;
  }
}

/** Reads the body in the frame's realm into a page-realm Uint8Array; more than `max` bytes is an error. */
async function readCapped(
  res: Response,
  max: number,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array(new ArrayBuffer(0));
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      if (signal.aborted) throw new NetGateError("failed", "aborted");
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = new Uint8Array(value as Uint8Array); // copy: a frame-realm array becomes a page-realm one
      total += chunk.byteLength;
      if (total > max) throw new NetGateError("too-large", "response too large");
      parts.push(chunk);
    }
  } catch (e) {
    void reader.cancel().catch(() => undefined);
    if (e instanceof NetGateError) throw e;
    throw new NetGateError("failed", signal.aborted ? "aborted" : "network error");
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

const isArrayBuffer = (v: unknown): v is ArrayBufferLike =>
  Object.prototype.toString.call(v) === "[object ArrayBuffer]";

/** The frame's socket, as the broker sees it: binary messages are copied into page-realm ArrayBuffers. */
function wrapSocket(ws: SocketLike, release: () => void): SocketLike {
  let onclose: SocketLike["onclose"] = null;
  ws.onclose = (e) => {
    release();
    onclose?.({ code: e.code, reason: e.reason, wasClean: e.wasClean });
  };
  return {
    get protocol() {
      return ws.protocol;
    },
    get binaryType() {
      return ws.binaryType;
    },
    set binaryType(v: string) {
      ws.binaryType = v;
    },
    get onopen() {
      return ws.onopen;
    },
    set onopen(fn) {
      ws.onopen = fn ? () => fn() : null;
    },
    get onmessage() {
      return ws.onmessage;
    },
    set onmessage(fn) {
      ws.onmessage = fn
        ? (e) =>
            fn({
              data: isArrayBuffer(e.data)
                ? new Uint8Array(e.data as ArrayBuffer).slice().buffer
                : e.data,
            })
        : null;
    },
    get onclose() {
      return onclose;
    },
    set onclose(fn) {
      onclose = fn;
    },
    get onerror() {
      return ws.onerror;
    },
    set onerror(fn) {
      ws.onerror = fn ? () => fn() : null;
    },
    send: (data) => {
      ws.send(data);
    },
    close: (code, reason) => {
      ws.close(code, reason);
    },
  };
}

/**
 * The real frame: a hidden same-origin iframe without `sandbox` (it must keep the page's origin) in a fixed container.
 * `src` is the net page URL; no `srcdoc`, no `blob:`, so the frame gets its own policy from the page it loads.
 */
export function domNetFrameFactory(doc: Document, src: string): NetFrameFactory {
  return () => {
    const frame = doc.createElement("iframe");
    frame.hidden = true;
    frame.setAttribute("aria-hidden", "true");
    frame.referrerPolicy = "no-referrer";
    frame.dataset.postapad = "net-frame-host";
    const loaded = new Promise<void>((resolve, reject) => {
      frame.addEventListener("load", () => resolve(), { once: true });
      frame.addEventListener("error", () => reject(new Error("net frame failed to load")), {
        once: true,
      });
    });
    frame.src = src;
    doc.body.append(frame);
    const win = (): Window & typeof globalThis => {
      const w = frame.contentWindow;
      if (!w) throw new Error("net frame has no window");
      return w as Window & typeof globalThis;
    };
    // Taken when the lock is added: a document that replaced the locked one later has no say in what is called.
    let lockedFetch: ((url: string, init: RequestInit) => Promise<Response>) | null = null;
    let LockedSocket: (new (url: string, protocols: string[]) => WebSocket) | null = null;
    return {
      loaded,
      inspect: () => ({
        origin: win().origin,
        marker: win().document.documentElement.dataset.postapad ?? null,
        pathname: win().location.pathname,
      }),
      lock: (policy) => {
        const w = win();
        const meta = w.document.createElement("meta");
        meta.httpEquiv = "Content-Security-Policy";
        meta.content = policy;
        w.document.head.append(meta);
        lockedFetch = w.fetch.bind(w);
        LockedSocket = w.WebSocket;
      },
      fetch: (url, init) =>
        lockedFetch ? lockedFetch(url, init) : Promise.reject(new Error("net frame is not locked")),
      openSocket: (url, protocols) => {
        if (!LockedSocket) throw new Error("net frame is not locked");
        return new LockedSocket(url, [...protocols]) as unknown as SocketLike;
      },
      remove: () => frame.remove(),
    };
  };
}
