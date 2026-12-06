// State of the print dialog: open or not, and the options (remembered on this device only).
import { useEffect, useState } from "preact/hooks";
import { DEFAULT_PRINT_OPTIONS, normalizePrintOptions, type PrintOptions } from "./plan";

const KEY = "postapad:print";

function load(): PrintOptions {
  try {
    const raw = localStorage.getItem(KEY);
    return raw === null ? DEFAULT_PRINT_OPTIONS : normalizePrintOptions(JSON.parse(raw));
  } catch {
    return DEFAULT_PRINT_OPTIONS;
  }
}

let open = false;
let options: PrintOptions | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((fn) => fn());

export const isPrintOpen = (): boolean => open;
export function setPrintOpen(v: boolean): void {
  if (open === v) return;
  open = v;
  notify();
}

export function getPrintOptions(): PrintOptions {
  options ??= load();
  return options;
}

export function setPrintOptions(next: PrintOptions): void {
  options = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // not remembered; the options still apply to this print
  }
  notify();
}

/** Re-renders on every change. */
export function usePrintState(): { open: boolean; options: PrintOptions } {
  const [, setN] = useState(0);
  useEffect(() => {
    const fn = () => setN((n) => n + 1);
    listeners.add(fn);
    fn();
    return () => void listeners.delete(fn);
  }, []);
  return { open, options: getPrintOptions() };
}

export function resetPrintForTests(): void {
  open = false;
  options = null;
}
