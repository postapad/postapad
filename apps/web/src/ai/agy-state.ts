// Whether the desktop shell offers the Antigravity CLI at all (its `status().enabled`). Unknown counts as off, so a
// stored agy provider never opens the AI gate before main has said so.
import { getPlatform } from "../platform";

let enabled = false;
const listeners = new Set<() => void>();

export const isAgyEnabled = (): boolean => enabled;

export function setAgyEnabled(on: boolean): void {
  if (enabled === on) return;
  enabled = on;
  for (const l of [...listeners]) l();
}

export function subscribeAgyEnabled(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** Asks the shell once; a shell without the AI bridge, or a failed call, leaves it off. */
export function loadAgyEnabled(): Promise<void> {
  const agy = getPlatform().desktop?.ai?.agy;
  if (!agy) return Promise.resolve();
  return agy.status().then(
    (s) => setAgyEnabled(s.enabled),
    () => undefined,
  );
}
