// Which plugin's settings page Settings > Plugins shows (not persisted). A plugin view asks for it with `settings.open`;
// the Settings button of a plugin row sets it too. The dialog reads it and shows the page with a Back button.
import {
  clearRequestedSettingsCategory,
  isSettingsDialogOpen,
  requestSettingsCategory,
  setSettingsDialogOpen,
  subscribeSettingsDialogOpen,
} from "../settings/ui";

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

// Closing the dialog forgets the page and any category request nobody took, so the next ordinary visit starts clean.
subscribeSettingsDialogOpen(() => {
  if (isSettingsDialogOpen()) return;
  clearRequestedSettingsCategory();
  showPluginSettings(null);
});

/**
 * What `settings.open` does for a call from a frame: only a frame the user is working in (it has focus, so the call
 * follows a click or key inside it) may open the dialog; a hidden background frame never may. Asking for the page that is
 * already shown changes nothing.
 */
export function settingsOpenDecision(o: {
  surface: "view" | "slot" | "settings" | "background";
  focused: boolean;
  alreadyShown: boolean;
}): "open" | "noop" | "declined" {
  if (o.surface === "background" || !o.focused) return "declined";
  return o.alreadyShown ? "noop" : "open";
}
