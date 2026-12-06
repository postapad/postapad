// Progress of a vault open, as reported by the desktop shell: a small external store plus the rule that
// decides when it is worth showing. A quick open (few files to read) never flashes a bar.
import { useEffect, useState } from "preact/hooks";
import type { OpeningProgress } from "@postapad/core";
import type { DesktopApi } from "../platform";

/** Show the bar at once when at least this many files still had to be read at the first report. */
export const OPENING_BIG_READS = 500;
/** Otherwise show it once the open has lasted this long (milliseconds). */
export const OPENING_SLOW_MS = 300;

export type OpeningState = OpeningProgress;

/** Pure rule: `first` is the first report of this open, `startedAt` when it came. */
export function shouldShowOpening(first: OpeningState, startedAt: number, now: number): boolean {
  return first.total - first.done >= OPENING_BIG_READS || now - startedAt >= OPENING_SLOW_MS;
}

let state: OpeningState | null = null;
let first: OpeningState | null = null;
let latest: OpeningState | null = null;
let listening = false;
let firstAt = 0;
let timer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

const emit = (): void => {
  for (const fn of [...listeners]) fn();
};

function reset(): void {
  first = null;
  latest = null;
  if (timer !== null) clearTimeout(timer);
  timer = null;
  if (state !== null) {
    state = null;
    emit();
  }
}

/** One report from the shell. Exported for tests. */
export function reportOpening(p: OpeningState, now: number = Date.now()): void {
  if (p.total <= 0 || p.done >= p.total) {
    reset();
    return;
  }
  latest = p;
  if (first === null) {
    first = p;
    firstAt = now;
  }
  const show = shouldShowOpening(first, firstAt, now);
  if (show) {
    state = p;
    emit();
  } else {
    // Nothing more may arrive for a while; the delay itself makes the open count as slow.
    timer ??= setTimeout(() => {
      timer = null;
      if (first !== null) {
        state = latest;
        emit();
      }
    }, OPENING_SLOW_MS);
  }
}
/** Subscribes to the shell's reports (once per page). */
export function listenForOpening(api: DesktopApi): void {
  if (listening || typeof api.vault.onOpening !== "function") return;
  listening = true;
  api.vault.onOpening((p) => {
    if (Number.isSafeInteger(p.done) && Number.isSafeInteger(p.total)) reportOpening(p);
  });
}

export function getOpening(): OpeningState | null {
  return state;
}

export function resetOpening(): void {
  reset();
}

export function useOpening(): OpeningState | null {
  const [v, setV] = useState(state);
  useEffect(() => {
    const fn = (): void => setV(state);
    listeners.add(fn);
    fn();
    return () => void listeners.delete(fn);
  }, []);
  return v;
}
