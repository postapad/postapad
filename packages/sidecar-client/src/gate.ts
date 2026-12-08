// A per-connection in-flight limiter. The sidecar answers `busy` once a connection has `maxInFlightPerConn`
// requests outstanding, so the client never sends more than a smaller number: reads and writes get separate
// FIFO lanes, which means a burst of reads can never keep a save from being sent. `busy` (for example caused
// by another user of the same connection) is retried with a capped exponential backoff; the host rejects a
// busy request before it does anything, so retrying is safe for every method.

import { SidecarStorageError } from "./errors";
import type { SidecarLimits } from "./protocol";

const WRITE_METHODS: ReadonlySet<string> = new Set([
  "create",
  "createMany",
  "write",
  "move",
  "trash",
  "restore",
  "purge",
  "createGroup",
  "renameGroup",
  "deleteGroup",
  "trashGroup",
  "putBlob",
  "trashBlob",
  "restoreBlob",
  "writeVaultFile",
  "trashVaultFile",
  "saveRevision",
  "restoreRevision",
  "adoptForeign",
  "ledgerEnable",
  "ledgerBackfill",
]);

export function isWriteMethod(method: string): boolean {
  return WRITE_METHODS.has(method);
}

/** The host or sidecar refused the request because the connection has too many in flight. */
export function isBusy(error: unknown): boolean {
  return error instanceof SidecarStorageError && error.detail === "busy";
}

interface Lane {
  readonly cap: number;
  active: number;
  readonly queue: (() => void)[];
}

export interface GateOptions {
  /** Waits before retry `attempt` (0-based); tests inject a fast one. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly maxBusyRetries?: number;
}

// Pure TypeScript without DOM types: the one timer the default backoff needs.
declare function setTimeout(callback: () => void, ms: number): unknown;

const RETRY_BASE_MS = 25;
const RETRY_CAP_MS = 800;

export class CallGate {
  private readonly reads: Lane;
  private readonly writes: Lane;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxRetries: number;

  constructor(limits: Pick<SidecarLimits, "maxInFlightPerConn">, options: GateOptions = {}) {
    const advertised = limits.maxInFlightPerConn as number | undefined;
    const max = Math.max(2, Number.isFinite(advertised) ? advertised! : 256);
    const writeCap = Math.max(1, Math.min(16, Math.floor(max / 8)));
    const readCap = Math.max(1, Math.min(64, max - writeCap - 16));
    this.reads = { cap: readCap, active: 0, queue: [] };
    this.writes = { cap: writeCap, active: 0, queue: [] };
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.maxRetries = options.maxBusyRetries ?? 10;
  }

  /** Runs `send` when its lane has a free slot, in arrival order; retries a `busy` answer with backoff. */
  async run<T>(method: string, send: () => Promise<T>): Promise<T> {
    const lane = isWriteMethod(method) ? this.writes : this.reads;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.slot(lane, send);
      } catch (error) {
        if (!isBusy(error) || attempt >= this.maxRetries) throw error;
        await this.sleep(Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** attempt));
      }
    }
  }

  private slot<T>(lane: Lane, send: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = (): void => {
        lane.active++;
        let p: Promise<T>;
        try {
          p = send();
        } catch (e) {
          p = Promise.reject(e instanceof Error ? e : new Error("send failed"));
        }
        p.then(resolve, reject).finally(() => {
          lane.active--;
          const next = lane.queue.shift();
          if (next) next();
        });
      };
      if (lane.active < lane.cap && lane.queue.length === 0) start();
      else lane.queue.push(start);
    });
  }
}
