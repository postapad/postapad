// Appearance (theme, accent, high contrast, font size) as <html> attributes.
// The no-flash part lives in public/theme-boot.js (classic script in <head>, because CSP forbids inline scripts);
// this module applies the same values once the bundle runs and whenever the stored value changes in another window.
// Theme comes from the settings schema (single source of the theme list and normalisation). Accent, high contrast
// and font size are not in the settings schema yet; they are read here from the same key with the same rules.
import { SETTINGS_KEY, THEME_MODES, normalizeSettings, parseRaw } from "../settings/schema";

export const THEMES = THEME_MODES;
export const ACCENTS = ["blue", "green", "purple", "orange", "rose", "gray"] as const;
export type Theme = (typeof THEMES)[number];
export type Accent = (typeof ACCENTS)[number];

export interface Appearance {
  theme: Theme;
  accent: Accent;
  highContrast: boolean;
  fontScale: number;
}

export const DEFAULT_APPEARANCE: Appearance = {
  theme: "system",
  accent: "blue",
  highContrast: false,
  fontScale: 1,
};

/** Toolbar quick toggle order: system -> light -> dark -> system. */
export function nextTheme(theme: Theme): Theme {
  return theme === "system" ? "light" : theme === "light" ? "dark" : "system";
}

/** Coerces untrusted stored JSON into a valid Appearance; unknown or bad values fall back to the defaults. */
export function normalizeAppearance(raw: unknown): Appearance {
  const r = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const theme = normalizeSettings(r).theme;
  const accent = ACCENTS.find((x) => x === r.accent) ?? DEFAULT_APPEARANCE.accent;
  const f = typeof r.fontScale === "number" ? r.fontScale : NaN;
  const fontScale = f >= 0.8 && f <= 2 ? f : DEFAULT_APPEARANCE.fontScale;
  return { theme, accent, highContrast: r.highContrast === true, fontScale };
}

/** Reads the stored appearance synchronously. Storage can throw (privacy modes): then the defaults apply. */
export function readStoredAppearance(
  storage: Storage | undefined = globalThis.localStorage,
): Appearance {
  try {
    return normalizeAppearance(parseRaw(storage?.getItem(SETTINGS_KEY)).raw);
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

/** Writes the attributes that tokens.css switches on. */
export function applyAppearance(root: HTMLElement, a: Appearance): void {
  root.dataset.theme = a.theme;
  root.dataset.accent = a.accent;
  if (a.highContrast) root.dataset.contrast = "high";
  else delete root.dataset.contrast;
  root.style.setProperty("--font-scale", String(a.fontScale));
}

let started = false;
/** Applies the stored appearance now (module evaluation, before the first render) and follows other windows. */
export function initAppearance(): void {
  if (started || typeof document === "undefined") return;
  started = true;
  applyAppearance(document.documentElement, readStoredAppearance());
  globalThis.addEventListener?.("storage", (e) => {
    if (e.key === SETTINGS_KEY || e.key === null)
      applyAppearance(document.documentElement, readStoredAppearance());
  });
}

initAppearance();
