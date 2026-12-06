// The request/response side of a transport: request ids, matching responses, ordered event delivery,
// cancellation and the up/down state of the storage engine (docs/desktop/SIDECAR-PROTOCOL.md sections 6, 9, 10).
// No timers: order comes from the order frames arrive in.

import type { StorageEvent } from "@postapad/core";
import { localError, toStorageError } from "./errors";
import {
  allStringsWellFormed,
  type AnyMethodName,
  type ConnId,
  type HostFrame,
  type HostMethodName,
  type ParamsOf,
  type RequestFrame,
  type RequestId,
  type ResultOf,
  type RpcTransport,
  type SidecarFrame,
} from "./protocol";

/** What the client needs of an `AbortSignal`, so no DOM or Node type is required. */
export interface CancelSignal {
  readonly aborted: boolean;
  addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: "abort", listener: () => void): void;
}

export interface RequestOptions {
  /** Called for every `progress` frame of this request. */
  readonly onProgress?: (handled: number, total: number) => void;
  /** Aborting sends a `$cancel`; the request then ends with `cancelled` or with its normal result. */
  readonly signal?: CancelSignal;
}

export type LinkState = "up" | "down" | "dead";
export type VaultStatus = Extract<SidecarFrame, { t: "status" }>;

export interface LinkOptions {
  /** Epoch of the connection when it was opened (from the host); a later epoch means a restart. */
  readonly epoch?: number;
  /** A listener threw. Listener errors never disturb frame handling. */
  readonly onListenerError?: (error: unknown) => void;
}

interface Pending {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly onProgress: ((handled: number, total: number) => void) | undefined;
}

interface Subscription {
  readonly conn: ConnId;
  readonly listener: (event: StorageEvent) => void;
}

export class SidecarLink {
  private nextId = 1;
  private readonly pending = new Map<RequestId, Pending>();
  private readonly subs = new Set<Subscription>();
  private readonly foreignListeners = new Set<() => void>();
  private readonly statusListeners = new Set<(status: VaultStatus) => void>();
  private readonly stateListeners = new Set<(state: LinkState, epoch: number) => void>();
  private waiters: { since: number; resolve: () => void; reject: (e: unknown) => void }[] = [];
  private readonly off: () => void;
  private disposed = false;

  /** `up` until the host says `down` (restart pending) or `dead` (it gave up). */
  state: LinkState = "up";
  /** Epoch of the last `link` frame (or the initial one); `null` before any. */
  epoch: number | null;
  /** Counts restarts seen: grows by one on every `up` after a `down` (or with a new epoch). */
  generation = 0;
  /** The last `status` frame. */
  status: VaultStatus | null = null;

  constructor(
    private readonly transport: RpcTransport,
    private readonly options: LinkOptions = {},
  ) {
    this.epoch = options.epoch ?? null;
    this.off = transport.onFrame((frame) => {
      this.handle(frame);
    });
  }

  /** A request on a vault connection. Rejects with `StorageError`. */
  request<M extends AnyMethodName>(
    conn: ConnId,
    method: M,
    params: ParamsOf<M>,
    options: RequestOptions = {},
  ): Promise<ResultOf<M>> {
    if (this.disposed)
      return Promise.reject(localError("unavailable", "storage connection is closed"));
    if (this.state !== "up" && !method.startsWith("$")) {
      return Promise.reject(
        localError("unavailable", "storage engine is not running", "sidecar-exited"),
      );
    }
    if (!allStringsWellFormed(params)) {
      return Promise.reject(localError("invalid-input", "text is not well-formed Unicode"));
    }
    const id = this.nextId++;
    return new Promise<ResultOf<M>>((resolve, reject) => {
      const { signal } = options;
      const onAbort = (): void => {
        this.cancel(conn, id);
      };
      const done = (): void => {
        signal?.removeEventListener("abort", onAbort);
      };
      this.pending.set(id, {
        method,
        onProgress: options.onProgress,
        resolve: (v) => {
          done();
          resolve(v as ResultOf<M>);
        },
        reject: (e) => {
          done();
          reject(e);
        },
      });
      const frame: RequestFrame = { id, conn, method, params };
      try {
        this.transport.send(frame);
      } catch {
        this.pending.delete(id);
        done();
        reject(localError("unavailable", "storage engine could not be reached"));
        return;
      }
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  /** A host request (`conn: 0`, `$` methods). Only a host transport may send these. */
  hostRequest<M extends HostMethodName>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>> {
    return this.request(0, method, params);
  }

  private cancel(conn: ConnId, id: RequestId): void {
    if (!this.pending.has(id)) return;
    if (this.transport.cancel) this.transport.cancel(conn, id);
    else this.hostRequest("$cancel", { conn, id }).catch(() => undefined);
  }

  /**
   * Subscribes to storage events as seen from connection `conn`: `origin` is `local` for events this
   * connection caused. Listeners run synchronously for each `evt` frame, before the response of the request
   * that caused it settles.
   */
  subscribe(conn: ConnId, listener: (event: StorageEvent) => void): () => void {
    const sub: Subscription = { conn, listener };
    this.subs.add(sub);
    return () => {
      this.subs.delete(sub);
    };
  }

  /** Listens for the vault's foreign-file changes (not a storage event). */
  onForeignChanged(listener: () => void): () => void {
    this.foreignListeners.add(listener);
    return () => {
      this.foreignListeners.delete(listener);
    };
  }

  onStatus(listener: (status: VaultStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  onState(listener: (state: LinkState, epoch: number) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  /**
   * Resolves when the engine is up again after the generation `since` (a restart happened). Rejects when the
   * link is disposed. Used to resolve an unknown outcome by reading.
   */
  waitForRestart(since: number): Promise<void> {
    if (this.disposed)
      return Promise.reject(localError("unavailable", "storage connection is closed"));
    if (this.state === "dead")
      return Promise.reject(
        localError("unavailable", "storage engine is not running", "sidecar-exited"),
      );
    if (this.generation > since && this.state === "up") return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.waiters.push({ since, resolve, reject });
    });
  }

  /** Stops listening; every request still waiting fails with `unavailable`. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.off();
    const error = (): Error => localError("unavailable", "storage connection is closed");
    for (const p of [...this.pending.values()]) p.reject(error());
    this.pending.clear();
    for (const w of this.waiters) w.reject(error());
    this.waiters = [];
    this.subs.clear();
    this.foreignListeners.clear();
    this.statusListeners.clear();
    this.stateListeners.clear();
  }

  // ---- incoming frames, in arrival order ----

  private handle(frame: SidecarFrame | HostFrame): void {
    if (this.disposed) return;
    switch (frame.t) {
      case "res": {
        if (frame.id === null) return; // an unmatched protocol error; the host maps these to a request
        const p = this.pending.get(frame.id);
        if (!p) return;
        this.pending.delete(frame.id);
        if (frame.ok) p.resolve(frame.result);
        else p.reject(toStorageError(frame.error));
        return;
      }
      case "evt":
        this.dispatch(frame);
        return;
      case "progress":
        this.guard(() => this.pending.get(frame.id)?.onProgress?.(frame.handled, frame.total));
        return;
      case "status":
        this.status = frame;
        for (const l of [...this.statusListeners]) this.guard(() => l(frame));
        return;
      case "link":
        this.onLink(frame);
        return;
    }
  }

  private dispatch(frame: Extract<SidecarFrame, { t: "evt" }>): void {
    const { event } = frame;
    if (event.kind === "foreign") {
      for (const l of [...this.foreignListeners]) this.guard(l);
      return;
    }
    for (const sub of [...this.subs]) {
      if (!this.subs.has(sub)) continue;
      const origin = frame.cause === sub.conn ? "local" : "external";
      this.guard(() => {
        sub.listener({ ...event, origin });
      });
    }
  }

  private onLink(frame: HostFrame): void {
    if (frame.state === "dead") {
      this.state = "dead";
      const waiters = this.waiters;
      this.waiters = [];
      this.notifyState(frame.epoch);
      for (const w of waiters) {
        w.reject(localError("unavailable", "storage engine is not running", "sidecar-exited"));
      }
      return;
    }
    if (frame.state === "down") {
      if (this.state !== "dead") this.state = "down";
      this.notifyState(frame.epoch);
      return;
    }
    if (this.state === "dead") return; // nothing comes back after the host gave up
    const restarted = this.state === "down" || (this.epoch !== null && frame.epoch !== this.epoch);
    this.state = "up";
    this.epoch = frame.epoch;
    if (!restarted) return;
    this.generation++;
    // Events during the downtime are lost: tell everyone to look again.
    for (const sub of [...this.subs]) {
      this.guard(() => {
        sub.listener({ kind: "reset", origin: "external" });
      });
    }
    this.notifyState(frame.epoch);
    const ready = this.waiters.filter((w) => this.generation > w.since);
    this.waiters = this.waiters.filter((w) => this.generation <= w.since);
    for (const w of ready) w.resolve();
  }

  private notifyState(epoch: number): void {
    for (const l of [...this.stateListeners]) this.guard(() => l(this.state, epoch));
  }

  private guard(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.options.onListenerError?.(error);
    }
  }
}
