// Open/close state of the label definitions dialog (not persisted).
import { useEffect, useState } from "preact/hooks";

let open = false;
const listeners = new Set<() => void>();

export const isLabelsDialogOpen = (): boolean => open;
export function setLabelsDialogOpen(v: boolean): void {
  if (open === v) return;
  open = v;
  listeners.forEach((fn) => fn());
}
export function useLabelsDialogOpen(): boolean {
  const [v, setV] = useState(open);
  useEffect(() => {
    const fn = () => setV(open);
    listeners.add(fn);
    return () => void listeners.delete(fn);
  }, []);
  return v;
}
