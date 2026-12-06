// On/off switch of the cat. Own prefixed localStorage key: the cat never touches note data or the note settings.
import { useEffect, useState } from "preact/hooks";

export const CAT_KEY = "postapad:cat";

type Listener = () => void;
const listeners = new Set<Listener>();

export function isCatEnabled(): boolean {
  try {
    return globalThis.localStorage.getItem(CAT_KEY) !== "off";
  } catch {
    return true;
  }
}

let memoryOff = false; // when storage throws, the choice lives for this session only

export function setCatEnabled(on: boolean): void {
  memoryOff = !on;
  try {
    globalThis.localStorage.setItem(CAT_KEY, on ? "on" : "off");
  } catch {
    /* keep it in memory only */
  }
  listeners.forEach((fn) => fn());
}

function read(): boolean {
  let stored: string | null = null;
  try {
    stored = globalThis.localStorage.getItem(CAT_KEY);
  } catch {
    return !memoryOff;
  }
  return stored === null ? !memoryOff : stored !== "off";
}

export function useCatEnabled(): boolean {
  const [on, setOn] = useState(read);
  useEffect(() => {
    const fn = () => setOn(read());
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === CAT_KEY) fn();
    };
    listeners.add(fn);
    globalThis.addEventListener("storage", onStorage);
    fn();
    return () => {
      listeners.delete(fn);
      globalThis.removeEventListener("storage", onStorage);
    };
  }, []);
  return on;
}
