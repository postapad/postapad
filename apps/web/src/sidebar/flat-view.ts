// "Flat list": the note list alone, every note (grouped ones too) in one list with its group name on each row,
// without the group tree above it. A per-device view choice, kept in localStorage.
import { useEffect, useState } from "preact/hooks";
import { names } from "../profiles/active";

const KEY = names().sidebarFlat;
let flat = false;
try {
  flat = localStorage.getItem(KEY) === "1";
} catch {
  /* storage blocked: the choice lasts for this session only */
}
const listeners = new Set<() => void>();

export const isFlat = (): boolean => flat;
export function setFlat(on: boolean): void {
  if (on === flat) return;
  flat = on;
  try {
    localStorage.setItem(KEY, on ? "1" : "0");
  } catch {
    /* ignore */
  }
  listeners.forEach((fn) => fn());
}
export function useFlat(): boolean {
  const [, bump] = useState(0);
  useEffect(() => {
    const fn = () => bump((n) => n + 1);
    listeners.add(fn);
    return () => void listeners.delete(fn);
  }, []);
  return flat;
}
