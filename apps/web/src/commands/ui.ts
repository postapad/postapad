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

/** What the palette lists: notes (quick open), commands (a leading ">"), or the open windows. */
export type PaletteMode = "notes" | "commands" | "windows";
let paletteMode: PaletteMode = "notes";
export const getPaletteMode = (): PaletteMode => paletteMode;

let paletteMounted = false;
/** The window draws the palette (the main window); the others have no list to show. */
export const isPaletteMounted = (): boolean => paletteMounted;
export function setPaletteMounted(v: boolean): void {
  paletteMounted = v;
}

let paletteOpen = false;
export const isPaletteOpen = (): boolean => paletteOpen;
export function setPaletteOpen(v: boolean): void {
  if (paletteOpen === v) return;
  paletteOpen = v;
  notify();
}
/** Opens the palette in a mode (also while it is open: the list switches). */
export function openPalette(mode: PaletteMode): void {
  paletteMode = mode;
  if (paletteOpen) notify();
  else setPaletteOpen(true);
}
/** Re-renders on every change (not only on a changed value): close+reopen within one frame must still re-sync the dialog. */
export function usePaletteOpen(): boolean {
  const [, setN] = useState(0);
  useEffect(() => {
    const fn = () => setN((n) => n + 1);
    listeners.add(fn);
    fn(); // an update may have landed between the render and this subscription
    return () => void listeners.delete(fn);
  }, []);
  return paletteOpen;
}

export function useShortcutsOpen(): boolean {
  const [v, setV] = useState(shortcutsOpen);
  useEffect(() => {
    const fn = () => setV(shortcutsOpen);
    listeners.add(fn);
    fn(); // an update may have landed between the render and this subscription
    return () => void listeners.delete(fn);
  }, []);
  return v;
}
