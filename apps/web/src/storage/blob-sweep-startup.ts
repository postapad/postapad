// Runs the orphan attachment sweep once per day, from the tab that holds the vault lock, after the startup
// recovery finished (the session turns `writable` on only then). No UI; the outcome goes to the debug console.
import { getBackend } from "../notes/store";
import { getSession, subscribeSession } from "../notes/session";
import { names } from "../profiles/active";
import { IdbBackend } from "./idb-backend";
import type { SweepOptions, SweepResult } from "./blob-sweep";

export const SWEEP_KEY = names().blobSweep;
export const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface SweepKeyStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** True when the last completed sweep is at least a day old (or unknown / unreadable / dated in the future). */
export function sweepDue(storage: SweepKeyStorage, now: number): boolean {
  try {
    const last = Number(storage.getItem(SWEEP_KEY));
    return !Number.isFinite(last) || last <= 0 || last > now || now - last >= SWEEP_INTERVAL_MS;
  } catch {
    return false; // storage unreadable: do not sweep without a way to rate-limit
  }
}

/** Runs `run` when a sweep is due and records the time when it finished; returns its result or `null`. */
export async function sweepIfDue(
  storage: SweepKeyStorage,
  now: () => number,
  run: () => Promise<SweepResult>,
  log: (message: string) => void = (m) => console.debug(m),
): Promise<SweepResult | null> {
  if (!sweepDue(storage, now())) return null;
  try {
    const r = await run();
    storage.setItem(SWEEP_KEY, String(now()));
    log(
      `attachment sweep: scanned ${r.scanned}, quarantined ${r.quarantined} (${r.quarantinedBytes} bytes), ` +
        `restored ${r.restored}, removed ${r.removed} (${r.removedBytes} bytes), kept ${r.kept}`,
    );
    return r;
  } catch (err) {
    log(`attachment sweep failed: ${err instanceof Error ? err.name : "error"}`);
    return null;
  }
}

/** Sweeps as soon as this tab is the writer (once per page load). */
export function scheduleOrphanSweep(): void {
  let started = false;
  const check = (): void => {
    if (started || !getSession().writable) return;
    started = true;
    unsubscribe();
    const b = getBackend();
    if (!(b instanceof IdbBackend)) return;
    try {
      void sweepIfDue(localStorage, Date.now, () => b.sweepOrphanBlobs());
    } catch {
      // localStorage not reachable: no way to rate-limit, so no sweep.
    }
  };
  const unsubscribe = subscribeSession(check);
  check();
}

/** For browser tests: forces a sweep with the given periods, bypassing the daily limit. */
export function sweepNow(options: SweepOptions): Promise<SweepResult> {
  const b = getBackend();
  if (!(b instanceof IdbBackend)) throw new Error("no IndexedDB backend");
  return b.sweepOrphanBlobs(options);
}
