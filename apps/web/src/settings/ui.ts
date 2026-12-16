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

export function subscribeSettingsDialogOpen(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

// A category another part of the app wants the dialog to show (a plugin's "Open settings"). The dialog applies it when
// it opens, or at once when it is already open; it is dropped when the dialog closes without taking it.
let requestedCategory: string | null = null;
const requestListeners = new Set<() => void>();
export function requestSettingsCategory(id: string): void {
  requestedCategory = id;
  requestListeners.forEach((fn) => fn());
}
export function takeRequestedSettingsCategory(): string | null {
  const id = requestedCategory;
  requestedCategory = null;
  return id;
}
export function clearRequestedSettingsCategory(): void {
  requestedCategory = null;
}
export function subscribeSettingsCategoryRequest(fn: () => void): () => void {
  requestListeners.add(fn);
  return () => void requestListeners.delete(fn);
}
