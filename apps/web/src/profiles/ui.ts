// Open state of the Manage profiles dialog and a request to open the chip's menu (the shortcut and the palette ask for
// it; the chip is the one place that shows it). Not persisted.
import { useEffect, useState } from "preact/hooks";

let manageOpen = false;
const manageListeners = new Set<() => void>();
let menuHandler: (() => void) | null = null;

export const isManageOpen = (): boolean => manageOpen;
export function setManageOpen(v: boolean): void {
  if (manageOpen === v) return;
  manageOpen = v;
  manageListeners.forEach((fn) => fn());
}
export function useManageOpen(): boolean {
  const [v, setV] = useState(manageOpen);
  useEffect(() => {
    const fn = () => setV(manageOpen);
    manageListeners.add(fn);
    fn();
    return () => void manageListeners.delete(fn);
  }, []);
  return v;
}

/** The chip registers how to open its menu; the command calls it. */
export function onOpenMenuRequest(fn: (() => void) | null): void {
  menuHandler = fn;
}
export const requestOpenMenu = (): void => menuHandler?.();
