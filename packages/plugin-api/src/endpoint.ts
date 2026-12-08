// One side of the RPC channel over a MessagePort-like object, and the plugin-side client built on it.

import {
  isEvent,
  isRequest,
  parseMessage,
  type HelloResult,
  type HostEvents,
  type HostToPlugin,
  type PluginEvents,
  type PluginToHost,
  type RpcError,
  type RpcErrorCode,
  type RpcMessage,
} from "./rpc";
import { PLUGIN_API } from "./version";

/** The part of `MessagePort` the channel uses. */
export interface RpcPort {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  start?(): void;
  close?(): void;
}

/** Thrown by request handlers to answer with an error code; rejected from `request` on errors. */
export class RpcFailure extends Error {
  constructor(
    readonly code: RpcErrorCode,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "RpcFailure";
  }
}

export interface EndpointHandlers {
  /** Answers one incoming request; throw RpcFailure for an error answer. */
  request?(method: string, params: unknown): unknown;
  event?(event: string, data: unknown): void;
  /** A message failed envelope validation (it was dropped or answered `invalid`). */
  invalid?(error: RpcError): void;
}

export class RpcEndpoint {
  private nextId = 1;
  private pending = new Map<number, { resolve(v: unknown): void; reject(e: unknown): void }>();
  private closed = false;
  private readonly listener = (event: { data: unknown }) => {
    this.receive(event.data);
  };

  constructor(
    private readonly port: RpcPort,
    private readonly handlers: EndpointHandlers = {},
  ) {
    port.addEventListener("message", this.listener);
    port.start?.();
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) return Promise.reject(new RpcFailure("closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.port.postMessage({ id, method, params });
    });
  }

  emit(event: string, data: unknown): void {
    if (!this.closed) this.port.postMessage({ event, data });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.port.removeEventListener("message", this.listener);
    this.port.close?.();
    for (const p of this.pending.values()) p.reject(new RpcFailure("closed"));
    this.pending.clear();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private receive(raw: unknown): void {
    if (this.closed) return;
    const parsed = parseMessage(raw);
    if (!parsed.ok) {
      this.handlers.invalid?.(parsed.error);
      // Answer a malformed request when its id is readable, so the sender does not wait forever.
      const id = (raw as { id?: unknown } | null)?.id;
      if (typeof id === "number" && Number.isInteger(id) && id > 0 && "method" in (raw as object)) {
        this.port.postMessage({ id, error: parsed.error });
      }
      return;
    }
    this.dispatch(parsed.message);
  }

  private dispatch(m: RpcMessage): void {
    if (isEvent(m)) {
      this.handlers.event?.(m.event, m.data);
      return;
    }
    if (isRequest(m)) {
      void this.answer(m.id, m.method, m.params);
      return;
    }
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    if ("error" in m) p.reject(new RpcFailure(m.error.code, m.error.message));
    else p.resolve(m.result);
  }

  private async answer(id: number, method: string, params: unknown): Promise<void> {
    let reply: unknown;
    try {
      if (!this.handlers.request) throw new RpcFailure("unsupported", method);
      const result = await this.handlers.request(method, params);
      reply = { id, result: result ?? {} };
    } catch (err) {
      const error: RpcError =
        err instanceof RpcFailure
          ? { code: err.code, message: err.message }
          : { code: "failed", message: err instanceof Error ? err.message : String(err) };
      reply = { id, error };
    }
    if (!this.closed) this.port.postMessage(reply);
  }
}

type Handler<M extends keyof HostToPlugin> = (
  params: HostToPlugin[M]["params"],
) => HostToPlugin[M]["result"] | Promise<HostToPlugin[M]["result"]>;

/**
 * Plugin-side client: typed calls to the host, host events, and handlers for host requests.
 * `ping` is answered automatically.
 */
export class PluginClient {
  private readonly endpoint: RpcEndpoint;
  private readonly listeners = new Map<string, Set<(data: unknown) => void>>();
  private readonly handlers = new Map<string, (params: unknown) => unknown>();

  constructor(port: RpcPort) {
    this.handlers.set("ping", () => ({}));
    this.endpoint = new RpcEndpoint(port, {
      request: (method, params) => {
        const h = this.handlers.get(method);
        if (!h) throw new RpcFailure("unsupported", method);
        return h(params);
      },
      event: (event, data) => {
        for (const l of this.listeners.get(event) ?? []) l(data);
      },
    });
  }

  /** First call of every plugin: announces the API version the plugin was built for. */
  hello(api: string = PLUGIN_API): Promise<HelloResult> {
    return this.call("plugin.hello", { api });
  }

  call<M extends keyof PluginToHost>(
    method: M,
    params: PluginToHost[M]["params"],
  ): Promise<PluginToHost[M]["result"]> {
    return this.endpoint.request(method, params) as Promise<PluginToHost[M]["result"]>;
  }

  on<E extends keyof HostEvents>(event: E, listener: (data: HostEvents[E]) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    const l = listener as (data: unknown) => void;
    set.add(l);
    return () => set.delete(l);
  }

  handle<M extends keyof HostToPlugin>(method: M, handler: Handler<M>): void {
    this.handlers.set(method, handler as (params: unknown) => unknown);
  }

  emit<E extends keyof PluginEvents>(event: E, data: PluginEvents[E]): void {
    this.endpoint.emit(event, data);
  }

  close(): void {
    this.endpoint.close();
  }
}

type Clone = <T>(value: T) => T;

/**
 * Two connected in-memory ports with MessagePort semantics: asynchronous delivery and structured
 * cloning of every message. For tests; the app uses a real MessageChannel.
 */
export function createPortPair(): [RpcPort, RpcPort] {
  const clone = (globalThis as { structuredClone?: Clone }).structuredClone;
  if (!clone) throw new Error("structuredClone is not available");
  type Listener = (event: { data: unknown }) => void;
  const sides = [new Set<Listener>(), new Set<Listener>()];
  let closed = false;
  const make = (self: number): RpcPort => ({
    postMessage(message) {
      if (closed) return;
      const data = clone(message);
      void Promise.resolve().then(() => {
        if (closed) return;
        for (const l of sides[1 - self]!) l({ data });
      });
    },
    addEventListener(_type, listener) {
      sides[self]!.add(listener);
    },
    removeEventListener(_type, listener) {
      sides[self]!.delete(listener);
    },
    close() {
      closed = true;
    },
  });
  return [make(0), make(1)];
}
