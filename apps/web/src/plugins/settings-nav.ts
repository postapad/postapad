// Which plugin's settings page Settings > Plugins shows (not persisted). A plugin view asks for it with `settings.open`;
// the Settings button of a plugin row sets it too. The dialog reads it and shows the page with a Back button.
import { requestSettingsCategory, setSettingsDialogOpen } from "../settings/ui";

let target: string | null = null;
const listeners = new Set<() => void>();

export const getPluginSettingsTarget = (): string | null => target;
export function subscribePluginSettings(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Shows (or, with null, leaves) a plugin's settings page inside Settings > Plugins. */
export function showPluginSettings(id: string | null): void {
  if (target === id) return;
  target = id;
  listeners.forEach((fn) => fn());
}

/** Opens the Settings dialog on Plugins at the plugin's settings page. */
export function openPluginSettings(id: string): void {
  showPluginSettings(id);
  requestSettingsCategory("plugins");
  setSettingsDialogOpen(true);
}
