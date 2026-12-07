// Which notes the automatic title mode has already asked about, and how much content they had then (non-space
// characters), so a note that was dismissed, ignored or answered is not asked again unless it changed a lot. Kept on
// this device only; a note id and a number, never any text.
import { names } from "../../profiles/active";

const KEY = names().aiTitleAsked;
const MAX = 300;

export interface AskedMemory {
  get(noteId: string): number | undefined;
  set(noteId: string, chars: number): void;
}

function load(): Record<string, number> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (typeof raw !== "object" || raw === null) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw)) if (typeof v === "number") out[k] = v;
    return out;
  } catch {
    return {};
  }
}

/** The device's memory (localStorage; an unavailable store just means notes may be asked about again). */
export const deviceAsked: AskedMemory = {
  get: (id) => load()[id.toUpperCase()],
  set: (id, chars) => {
    const key = id.toUpperCase();
    // Re-inserted last: the oldest entries are dropped first.
    const kept = Object.entries(load()).filter(([k]) => k !== key);
    kept.push([key, chars]);
    try {
      localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(kept.slice(-MAX))));
    } catch {
      // no storage: nothing is remembered
    }
  },
};

/** An in-memory memory (tests). */
export function memoryAsked(): AskedMemory {
  const m = new Map<string, number>();
  return { get: (id) => m.get(id.toUpperCase()), set: (id, c) => void m.set(id.toUpperCase(), c) };
}
