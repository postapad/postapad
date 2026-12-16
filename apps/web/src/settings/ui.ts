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

// A category another part of the app wants the dialog to show when it opens (read once by the dialog).
let requestedCategory: string | null = null;
export function requestSettingsCategory(id: string): void {
  requestedCategory = id;
}
export function takeRequestedSettingsCategory(): string | null {
  const id = requestedCategory;
  requestedCategory = null;
  return id;
}
