// Apply-effects: push settings to the page. Placeholders until theme tokens (T1-xx) and the language switcher land.
import { getSettings, subscribeSettings } from "./store";
import type { Settings } from "./schema";

function applyTheme(s: Settings): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = s.theme; // placeholder: CSS tokens consume this later
}

/** Run once from main.tsx before the first render. Language is applied by the i18n module itself. */
export function startSettingsEffects(): () => void {
  applyTheme(getSettings());
  return subscribeSettings(applyTheme);
}
