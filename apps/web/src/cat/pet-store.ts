// The cat's needs as one device-wide value in localStorage (`postapad:cat-pet`). Cosmetic only, never in the settings
// export. Writes are throttled (at most one per 5 s, the last change always goes out) and one is made on pagehide.
import { useEffect, useState } from "preact/hooks";
import { catchUp, defaultPet, normalizePet, type PetState } from "./pet";

export const PET_KEY = "postapad:cat-pet";
export const SAVE_EVERY_MS = 5000;

let state: PetState | null = null;
let lastSave = 0;
let dirty = false;
let timer = 0;
let hooked = false;
const subs = new Set<() => void>();

function read(now: number): PetState {
  try {
    const raw = localStorage.getItem(PET_KEY);
    if (raw !== null) return catchUp(normalizePet(JSON.parse(raw) as unknown, now), now);
  } catch {
    /* unreadable storage or JSON: start fresh */
  }
  return defaultPet(now);
}

export function flushPet(): void {
  window.clearTimeout(timer);
  timer = 0;
  if (!dirty || state === null) return;
  dirty = false;
  lastSave = Date.now();
  try {
    localStorage.setItem(PET_KEY, JSON.stringify(state));
  } catch {
    /* storage may be full or blocked: the cat just forgets */
  }
}

function scheduleSave(): void {
  dirty = true;
  if (!hooked) {
    hooked = true;
    globalThis.addEventListener("pagehide", flushPet);
  }
  if (timer !== 0) return;
  const wait = Math.max(0, SAVE_EVERY_MS - (Date.now() - lastSave));
  timer = window.setTimeout(flushPet, wait);
}

export function getPet(): PetState {
  state ??= read(Date.now());
  return state;
}

/** Applies a change. Returns the new value; subscribers hear about it only when the value is a new object. */
export function updatePet(fn: (p: PetState) => PetState): PetState {
  const cur = getPet();
  const next = fn(cur);
  if (next === cur) return cur;
  state = next;
  scheduleSave();
  subs.forEach((f) => f());
  return next;
}

export function resetPet(): void {
  updatePet(() => defaultPet(Date.now()));
  flushPet();
}

export function subscribePet(fn: () => void): () => void {
  subs.add(fn);
  return () => void subs.delete(fn);
}

export function usePet(): PetState {
  const [v, setV] = useState(getPet);
  useEffect(() => {
    const fn = () => setV(getPet());
    fn();
    return subscribePet(fn);
  }, []);
  return v;
}
