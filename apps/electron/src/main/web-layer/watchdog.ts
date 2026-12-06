// Boot watchdog for a downloaded layer on probation (its first boot after apply; D-144). Events decide first: the
// page's `booted` clears it, `bootFailed`, a renderer crash or a failed load of the page fail it at once. A timer per
// window is only the backstop for a page that never reports. The timer decides which layer runs (liveness), never
// the order of a write: the rollback it triggers goes through the updater queue and the flush handshake (I-27).
// The embedded layer is never watched, and a layer that booted once is never rolled back by this module.

export const DEFAULT_BOOT_TIMEOUT_MS = 30_000;

export type BootFailure = "page" | "timeout" | "render-gone" | "load-failed";

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface WatchdogDeps {
  readonly timeoutMs: number;
  /** The layer on probation now (null: none, or the embedded layer is served). */
  probation(): string | null;
  /** Called once per layer id: roll it back. */
  onFail(id: string, reason: BootFailure): void;
  timers?: Timers;
}

export interface Watchdog {
  /** A window's main frame started loading the app: watch it while a layer is on probation. */
  arm(windowId: number): void;
  /**
   * The page of `windowId` reported `booted(id)`. Returns false for a late report about a layer that already failed
   * (the caller must not pass it on: the rollback stands).
   */
  booted(windowId: number, id: string | null): boolean;
  /** The page reported a start failure of layer `id`. */
  failed(id: string | null, reason?: BootFailure): void;
  /** The renderer of `windowId` went away or its page failed to load: fails the layer if that window was armed. */
  windowFailed(windowId: number, reason: BootFailure): void;
  /** The window closed (or left the app): stop watching it, no verdict. */
  disarm(windowId: number): void;
  /** Windows armed now (for tests and logs). */
  armed(): number;
}

const realTimers: Timers = {
  set: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref();
    return t;
  },
  clear: (h) => {
    clearTimeout(h as ReturnType<typeof setTimeout>);
  },
};

/** The backstop in ms: `POSTAPAD_BOOT_TIMEOUT_MS` only in an unpackaged app (tests), else 30 s. */
export function bootTimeoutMs(
  packaged: boolean,
  env: Readonly<Record<string, string | undefined>>,
): number {
  const raw = packaged ? undefined : env.POSTAPAD_BOOT_TIMEOUT_MS;
  if (raw === undefined || !/^\d{1,7}$/.test(raw)) return DEFAULT_BOOT_TIMEOUT_MS;
  const ms = Number(raw);
  return ms >= 100 ? ms : DEFAULT_BOOT_TIMEOUT_MS;
}

export function createWatchdog(deps: WatchdogDeps): Watchdog {
  const timers = deps.timers ?? realTimers;
  const watched = new Map<number, { id: string; handle: unknown }>();
  const failedIds = new Set<string>();
  const bootedIds = new Set<string>();

  const stop = (windowId: number): void => {
    const w = watched.get(windowId);
    if (!w) return;
    timers.clear(w.handle);
    watched.delete(windowId);
  };
  const stopLayer = (id: string): void => {
    for (const [windowId, w] of [...watched]) if (w.id === id) stop(windowId);
  };
  const fail = (id: string, reason: BootFailure): void => {
    if (failedIds.has(id) || bootedIds.has(id) || deps.probation() !== id) return;
    failedIds.add(id);
    stopLayer(id);
    deps.onFail(id, reason);
  };

  return {
    arm(windowId) {
      stop(windowId);
      const id = deps.probation();
      if (id === null || failedIds.has(id) || bootedIds.has(id)) return;
      const handle = timers.set(() => {
        if (watched.get(windowId)?.handle !== handle) return;
        watched.delete(windowId);
        fail(id, "timeout");
      }, deps.timeoutMs);
      watched.set(windowId, { id, handle });
    },
    booted(windowId, id) {
      if (id !== null && failedIds.has(id)) return false;
      stop(windowId);
      if (id !== null && deps.probation() === id) {
        // First success: the layer is good for every window.
        bootedIds.add(id);
        stopLayer(id);
      }
      return true;
    },
    failed(id, reason = "page") {
      if (id !== null) fail(id, reason);
    },
    windowFailed(windowId, reason) {
      const w = watched.get(windowId);
      if (!w) return;
      stop(windowId);
      fail(w.id, reason);
    },
    disarm(windowId) {
      stop(windowId);
    },
    armed: () => watched.size,
  };
}
