// Appearance (theme, accent, high contrast, font size) as <html> attributes.
// The no-flash part lives in public/theme-boot.js (classic script in <head>, because CSP forbids inline scripts);
// this module applies the same values once the bundle runs and whenever the stored value changes in another window.
// Theme comes from the settings schema (single source of the theme list and normalisation). Accent, high contrast
// and font size are not in the settings schema yet; they are read here from the same key with the same rules.
import { optionalGlobal } from "../optional-env";
import {
  ACCENT_IDS,
  SETTINGS_KEY,
  THEME_MODES,
  UI_STYLES,
  normalizeSettings,
  parseRaw,
} from "@postapad/core";

export const THEMES = THEME_MODES;
export type Theme = (typeof THEMES)[number];
export type Accent = (typeof ACCENT_IDS)[number];
export type UiStyle = (typeof UI_STYLES)[number];

export interface Appearance {
  theme: Theme;
  accent: Accent;
  uiStyle: UiStyle;
  highContrast: boolean;
  fontScale: number;
}

export const DEFAULT_APPEARANCE: Appearance = {
  theme: "system",
  accent: "blue",
  uiStyle: "classic",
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
  const accent = ACCENT_IDS.find((x) => x === r.accent) ?? DEFAULT_APPEARANCE.accent;
  const f = typeof r.fontScale === "number" ? r.fontScale : NaN;
  const fontScale = f >= 0.8 && f <= 2 ? f : DEFAULT_APPEARANCE.fontScale;
  const uiStyle = normalizeSettings(r).uiStyle;
  return { theme, accent, uiStyle, highContrast: r.highContrast === true, fontScale };
}

/** Reads the stored appearance synchronously. Storage can throw (privacy modes): then the defaults apply. */
export function readStoredAppearance(
  storage: Storage | undefined = optionalGlobal.localStorage,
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
  root.dataset.style = a.uiStyle;
  if (a.highContrast) root.dataset.contrast = "high";
  else delete root.dataset.contrast;
  root.style.setProperty("--font-scale", String(a.fontScale));
}

/**
 * Browser theme-color per effective scheme and contrast. These are the app bar colour (--app-bar-bg, which is
 * --surface-2) in each mode. public/theme-boot.js carries the same values for the first paint; a unit test keeps them equal.
 */
export const APP_BAR_COLORS = {
  light: "#f7f8fa",
  dark: "#252a30",
  hcLight: "#ffffff",
  hcDark: "#000000",
} as const;

/** Same, for the cubical style (its --app-bar-bg); high contrast keeps the classic values above. */
export const APP_BAR_COLORS_CUBICAL = { light: "#f5f5f5", dark: "#111111" } as const;

/** "rgb(r, g, b)" (comma or space form, opaque) to "#rrggbb"; null for anything else (e.g. a transparent fallback). */
export function toHexColor(css: string): string | null {
  const m =
    /^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})(?:[\s,/]+(?:1|1\.0+|100%))?\s*\)$/.exec(
      css.trim(),
    );
  if (!m) return null;
  return "#" + [m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, "0")).join("");
}

let probe: HTMLElement | null = null;
/** Resolves the app bar token to a real colour through a hidden element (the token may be color-mix()). */
function resolveAppBar(doc: Document): string | null {
  if (!probe) {
    probe = doc.createElement("span");
    probe.setAttribute("aria-hidden", "true");
    probe.style.position = "absolute";
    probe.style.visibility = "hidden";
    probe.style.pointerEvents = "none";
    doc.documentElement.append(probe);
  }
  probe.style.backgroundColor = "var(--app-bar-bg)";
  return toHexColor(getComputedStyle(probe).backgroundColor);
}

/**
 * Writes the resolved app bar colour to <meta name="theme-color">, so the browser and an installed app's title bar
 * match the bar. Skips the write when the token does not resolve (stylesheet not yet applied): the boot value stays.
 */
export function syncThemeColor(doc: Document = document): void {
  const hex = resolveAppBar(doc);
  if (!hex) return;
  let meta = doc.querySelector('meta[name="theme-color"]');
  if (!meta) {
    meta = doc.createElement("meta");
    meta.setAttribute("name", "theme-color");
    doc.head.append(meta);
  }
  if (meta.getAttribute("content") !== hex) meta.setAttribute("content", hex);
}

let started = false;
/** Applies the stored appearance now (module evaluation, before the first render) and follows other windows. */
export function initAppearance(): void {
  if (started || typeof document === "undefined") return;
  started = true;
  applyAppearance(document.documentElement, readStoredAppearance());
  optionalGlobal.addEventListener?.("storage", (e) => {
    if (e.key === SETTINGS_KEY || e.key === null)
      applyAppearance(document.documentElement, readStoredAppearance());
  });
  syncThemeColor();
  // Any writer of the theme attributes (this module, the settings apply-effects) and an OS light/dark switch.
  new MutationObserver(() => syncThemeColor()).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "data-accent", "data-style", "data-contrast"],
  });
  optionalGlobal
    .matchMedia?.("(prefers-color-scheme: dark)")
    .addEventListener("change", () => syncThemeColor());
}

initAppearance();
