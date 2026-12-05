// Small UI state shared by menus and dialogs (not persisted).
import { useEffect, useState } from "preact/hooks";

let shortcutsOpen = false;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((fn) => fn());

export const isShortcutsOpen = (): boolean => shortcutsOpen;
export function setShortcutsOpen(v: boolean): void {
  if (shortcutsOpen === v) return;
  shortcutsOpen = v;
  notify();
}

let paletteOpen = false;
export const isPaletteOpen = (): boolean => paletteOpen;
export function setPaletteOpen(v: boolean): void {
  if (paletteOpen === v) return;
  paletteOpen = v;
  notify();
}
export function usePaletteOpen(): boolean {
  const [v, setV] = useState(paletteOpen);
  useEffect(() => {
    const fn = () => setV(paletteOpen);
    listeners.add(fn);
    return () => void listeners.delete(fn);
  }, []);
  return v;
}

export function useShortcutsOpen(): boolean {
  const [v, setV] = useState(shortcutsOpen);
  useEffect(() => {
    const fn = () => setV(shortcutsOpen);
    listeners.add(fn);
    return () => void listeners.delete(fn);
  }, []);
  return v;
}
