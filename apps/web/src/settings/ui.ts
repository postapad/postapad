// Open/close state of the settings dialog (not persisted).
import { useEffect, useState } from "preact/hooks";

let open = false;
const listeners = new Set<() => void>();

export const isSettingsDialogOpen = (): boolean => open;
export function setSettingsDialogOpen(v: boolean): void {
  if (open === v) return;
  open = v;
  listeners.forEach((fn) => fn());
}
export function useSettingsDialogOpen(): boolean {
  const [v, setV] = useState(open);
  useEffect(() => {
    const fn = () => setV(open);
    listeners.add(fn);
    fn(); // an update may have landed between the render and this subscription
    return () => void listeners.delete(fn);
  }, []);
  return v;
}
