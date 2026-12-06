// Apply-effects: push settings to the page. Language is applied by the i18n module itself.
import { applyAppearance } from "../appearance/appearance";
import { getSettings, subscribeSettings } from "./store";
import type { Settings } from "@postapad/core";

/** Theme, accent, high contrast and text size go to <html> in this window; other windows follow the storage event. */
function applyTheme(s: Settings): void {
  if (typeof document === "undefined") return;
  applyAppearance(document.documentElement, {
    theme: s.theme,
    accent: s.accent,
    uiStyle: s.uiStyle,
    highContrast: s.highContrast,
    fontScale: s.fontScale,
  });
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
