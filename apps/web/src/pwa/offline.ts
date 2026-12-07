// Page side of the offline cache: registers /sw.js (app scope only) and tracks "Preparing offline n%" / "Ready offline".
// The worker does the caching; this module only listens to its progress messages.

import { maybe } from "../optional-env";
import { getPlatform } from "../platform";
import { watchUpdates } from "../update";

export type OfflineState =
  { phase: "unsupported" | "idle" | "ready" } | { phase: "preparing"; percent: number };

const MSG = "postapad:sw";
let state: OfflineState = { phase: "idle" };
const listeners = new Set<() => void>();

function set(next: OfflineState): void {
  state = next;
  listeners.forEach((fn) => fn());
}

export const getOfflineState = (): OfflineState => state;

export function subscribeOffline(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function onMessage(e: MessageEvent): void {
  const d = e.data as { type?: string; state?: string; percent?: number; update?: boolean } | null;
  // Downloads of a waiting update belong to the update dialog, not to this release's offline state.
  if (d?.type !== MSG || d.update === true) return;
  if (d.state === "ready") set({ phase: "ready" });
  else if (d.state === "preparing") set({ phase: "preparing", percent: d.percent ?? 0 });
  // Finishing a release's files failed (offline): it still runs, from the network or the previous release's cache.
  else if (d.state === "failed") set({ phase: "idle" });
}

/**
 * Registers the service worker at the app base path. Production builds only: the dev server has no /sw.js.
 * The registration scope equals the manifest scope, so a sibling app on the same origin is never intercepted.
 */
export async function registerOffline(): Promise<void> {
  if (!import.meta.env.PROD || !("serviceWorker" in navigator)) {
    set({ phase: "unsupported" });
    return;
  }
  const base = import.meta.env.BASE_URL;
  navigator.serviceWorker.addEventListener("message", onMessage);
  try {
    const reg = await navigator.serviceWorker.register(`${base}sw.js`, { scope: base });
    watchUpdates(reg);
    // A worker that takes over may not have all its files yet (the page already ran its release): asking for the
    // status makes it finish them, so this release also works offline.
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      navigator.serviceWorker.controller?.postMessage({ type: MSG, request: "status" });
    });
    const ready = await navigator.serviceWorker.ready;
    // A returning visit has no install progress to report; ask the active worker whether its cache is complete.
    (ready.active ?? reg.active)?.postMessage({ type: MSG, request: "status" });
  } catch {
    set({ phase: "unsupported" }); // e.g. private mode or blocked workers: the app still works online
  }
}

const ASKED_KEY = "postapad:persist-asked";

/** Asks the browser to keep local data from eviction. Asked once per browser profile; the answer is not stored. */
export async function requestPersistentStorage(): Promise<void> {
  try {
    if (!getPlatform().hasPwa) return;
    if (!maybe(navigator).storage?.persist || localStorage.getItem(ASKED_KEY)) return;
    if (await maybe(navigator.storage).persisted?.()) return;
    localStorage.setItem(ASKED_KEY, "1");
    await navigator.storage.persist();
  } catch {
    /* storage may be unavailable; nothing to do */
  }
}
