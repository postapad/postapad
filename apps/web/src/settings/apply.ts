// Apply-effects: push settings to the page. Placeholders until theme tokens (T1-xx) and the language switcher land.
import { getSettings, subscribeSettings } from "./store";
import type { Settings } from "./schema";

function applyTheme(s: Settings): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = s.theme; // placeholder: CSS tokens consume this later
}

/** Interface size via CSS zoom on <html> (CSSOM write, allowed under the strict CSP). Off on touch devices. */
export function uiScaleAvailable(): boolean {
  return typeof matchMedia === "function" ? !matchMedia("(pointer: coarse)").matches : true;
}

function applyUiScale(s: Settings): void {
  if (typeof document === "undefined") return;
  const scale = uiScaleAvailable() ? s.uiScale : 1;
  document.documentElement.style.setProperty("zoom", String(scale));
  document.documentElement.style.setProperty("--ui-scale", String(scale));
}

function applyAll(s: Settings): void {
  applyTheme(s);
  applyUiScale(s);
}

/** Run once from main.tsx before the first render. Language is applied by the i18n module itself. */
export function startSettingsEffects(): () => void {
  applyAll(getSettings());
  return subscribeSettings(applyAll);
}
