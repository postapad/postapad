// Boot watchdog for a downloaded layer on probation (its first boot after apply; D-144). Events decide first: the
// page's `booted` clears it, `bootFailed`, a renderer crash or a failed load of the page fail it at once. A timer per
// window is only the backstop for a page that never reports. The timer decides which layer runs (liveness), never
// the order of a write: the rollback it triggers goes through the updater queue and the flush handshake.
// The embedded layer is never watched, and a layer that booted once is never rolled back by this module.
// A page's report counts for the layer that served that window's navigation (recorded here at arm time), never for
// the layer main serves at the moment the report arrives: a page left over from the old layer cannot confirm the new.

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
  /** Id of the layer the app:// handler serves now (null: embedded). */
  served(): string | null;
  /** Called once per layer id: roll it back. */
  onFail(id: string, reason: BootFailure): void;
  timers?: Timers;
}

export interface Watchdog {
  /**
   * A window's main frame started loading the app: remember the layer that serves it, and watch it while that layer
   * is on probation.
   */
  arm(windowId: number): void;
  /** The layer recorded for the page of `windowId` (null: embedded; undefined: not an app page). */
  layerOf(windowId: number): string | null | undefined;
  /**
   * The page of `windowId` reported that its shell rendered. `layer` is the layer that served the page; `confirm` is
   * true only when that layer is the one on probation and has not failed (the caller then clears probation). `late`
   * marks a report about a layer that already failed: the rollback stands.
   */
  booted(windowId: number): { layer: string | null; confirm: boolean; late: boolean };
  /** The page of `windowId` reported a start failure: fails the layer that served it, if that one is on probation. */
  pageFailed(windowId: number): void;
  /** The renderer of `windowId` went away or its page failed to load: fails the layer if that window was armed. */
  windowFailed(windowId: number, reason: BootFailure): void;
  /** The window closed (or left the app): stop watching it and forget its layer, no verdict. */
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
  const layers = new Map<number, string | null>();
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
      const layer = deps.served();
      layers.set(windowId, layer);
      const id = deps.probation();
      if (id === null || id !== layer || failedIds.has(id) || bootedIds.has(id)) return;
      const handle = timers.set(() => {
        if (watched.get(windowId)?.handle !== handle) return;
        watched.delete(windowId);
        fail(id, "timeout");
      }, deps.timeoutMs);
      watched.set(windowId, { id, handle });
    },
    layerOf: (windowId) => layers.get(windowId),
    booted(windowId) {
      const layer = layers.get(windowId) ?? null;
      if (layer !== null && failedIds.has(layer)) return { layer, confirm: false, late: true };
      stop(windowId);
      if (layer !== null && deps.probation() === layer) {
        // First success: the layer is good for every window.
        bootedIds.add(layer);
        stopLayer(layer);
        return { layer, confirm: true, late: false };
      }
      return { layer, confirm: false, late: false };
    },
    pageFailed(windowId) {
      const layer = layers.get(windowId);
      if (layer !== undefined && layer !== null) fail(layer, "page");
    },
    windowFailed(windowId, reason) {
      const w = watched.get(windowId);
      if (!w) return;
      stop(windowId);
      fail(w.id, reason);
    },
    disarm(windowId) {
      stop(windowId);
      layers.delete(windowId);
    },
    armed: () => watched.size,
  };
}
