// Safe mode (docs/PLUGINS.md section 9): start with zero sandboxed plugins. Pure decisions; the app
// owns the storage and the UI.

/** localStorage key of the boot counter (app-prefixed). */
export const BOOT_COUNTER_KEY = "postapad:plugins:boot";
/** Unfinished boots after which the app offers safe mode. */
export const SAFE_MODE_OFFER_AFTER = 2;
/** URL query parameter and Electron command-line flag. */
export const SAFE_MODE_QUERY = "safe-mode";
export const SAFE_MODE_FLAG = "--safe-mode";

export type SafeModeTrigger = "url" | "menu" | "flag";

export interface SafeModeInput {
  /** `location.search` of the window. */
  search?: string;
  /** Electron command line (main passes the decision to the renderer, never argv itself). */
  argv?: readonly string[];
  /** Set when the user chose Help > Restart in safe mode (one-shot, cleared on use). */
  requestedFromMenu?: boolean;
}

/** Whether this start is in safe mode, and why. */
export function safeModeTrigger(input: SafeModeInput): SafeModeTrigger | null {
  if (input.requestedFromMenu) return "menu";
  if (input.search !== undefined) {
    const query = input.search.startsWith("?") ? input.search.slice(1) : input.search;
    for (const part of query.split("&")) {
      const name = part.split("=")[0];
      if (name === SAFE_MODE_QUERY) return "url";
    }
  }
  if (input.argv?.includes(SAFE_MODE_FLAG)) return "flag";
  return null;
}

/** What the app does about plugins on this start. */
export interface PluginStartPlan {
  /** Load sandboxed plugins (first-party included). */
  loadPlugins: boolean;
  /** `frame-src` source for plugin frames; `'none'` in safe mode. */
  pluginFrameSrc: "'none'" | "plugin-host";
  /** Show the "Safe mode is on" banner with "Restart normally". */
  banner: boolean;
}

export function planPluginStart(
  safe: SafeModeTrigger | null,
  pluginsEnabled: boolean,
): PluginStartPlan {
  if (safe) return { loadPlugins: false, pluginFrameSrc: "'none'", banner: true };
  return {
    loadPlugins: pluginsEnabled,
    pluginFrameSrc: pluginsEnabled ? "plugin-host" : "'none'",
    banner: false,
  };
}

/**
 * Boot counter: incremented right before plugins start loading, cleared when the app reaches its
 * "booted" state. A state, not a timer: a slow boot that finishes clears it.
 */
export function parseBootCounter(raw: string | null): number {
  if (raw === null || !/^\d{1,4}$/.test(raw)) return 0;
  return Number(raw);
}

/** Value to store right before plugins start loading. */
export function bootCounterBeforeLoad(raw: string | null): string {
  return String(Math.min(parseBootCounter(raw) + 1, 9999));
}

/** Offer safe mode at startup when this many earlier boots started plugins but never finished. */
export function shouldOfferSafeMode(raw: string | null): boolean {
  return parseBootCounter(raw) >= SAFE_MODE_OFFER_AFTER;
}
