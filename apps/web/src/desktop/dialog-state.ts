// Whether the "Switch vault" dialog is open. Tiny external store, like the update dialog's.
import { useEffect, useState } from "preact/hooks";

let open = false;
const listeners = new Set<() => void>();

export const isVaultDialogOpen = (): boolean => open;
export function setVaultDialogOpen(v: boolean): void {
  if (open === v) return;
  open = v;
  for (const fn of [...listeners]) fn();
}

export function useVaultDialogOpen(): boolean {
  const [v, setV] = useState(open);
  useEffect(() => {
    const fn = (): void => setV(open);
    listeners.add(fn);
    fn();
    return () => void listeners.delete(fn);
  }, []);
  return v;
}
