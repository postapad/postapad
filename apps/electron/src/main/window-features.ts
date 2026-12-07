// Window behaviour of the desktop app that has no business in the entry file: where a note window opens, and the
// title-bar overlay (the web menubar is the title bar on Windows). Pure, so it is unit tested.
import type { BrowserWindowConstructorOptions } from "electron";
import { MIN_HEIGHT, MIN_WIDTH, type Rect } from "./window-state";

/** Height of the caption-button strip; the web menubar is at least this tall (see the overlay CSS). */
export const OVERLAY_HEIGHT = 32;

/** A `window.open` feature string such as `popup=yes,left=10,top=20,width=520,height=680`, as far as it is numeric. */
export function parseWindowFeatures(features: string): Partial<Rect> {
  const out: Partial<Rect> = {};
  for (const part of features.split(",")) {
    const [rawKey, rawValue] = part.split("=");
    const key = rawKey?.trim();
    const value = rawValue?.trim() ?? "";
    if (!/^-?\d{1,6}$/.test(value)) continue;
    const n = Number(value);
    if (key === "left") out.x = n;
    else if (key === "top") out.y = n;
    else if (key === "width") out.width = n;
    else if (key === "height") out.height = n;
  }
  return out;
}

const intersectsEnough = (r: Rect, a: Rect): boolean =>
  Math.min(r.x + r.width, a.x + a.width) - Math.max(r.x, a.x) >= 100 &&
  Math.min(r.y + r.height, a.y + a.height) - Math.max(r.y, a.y) >= 100;

/**
 * Where a note window opens: the place and size the web app asked for (it remembers each note's window), kept
 * on a screen and above the minimum size; the saved size of the main window when the request has none. No
 * position when the request is off every screen: the system then places the window.
 */
export function noteWindowBounds(
  features: string,
  fallback: { width: number; height: number } | null,
  workAreas: readonly Rect[],
  min: { width: number; height: number } = { width: MIN_WIDTH, height: MIN_HEIGHT },
): { x?: number; y?: number; width: number; height: number } {
  const f = parseWindowFeatures(features);
  const biggest = workAreas.reduce(
    (m, a) => ({ w: Math.max(m.w, a.width), h: Math.max(m.h, a.height) }),
    { w: 4096, h: 4096 },
  );
  const width = Math.min(Math.max(f.width ?? fallback?.width ?? min.width, min.width), biggest.w);
  const height = Math.min(
    Math.max(f.height ?? fallback?.height ?? min.height, min.height),
    biggest.h,
  );
  if (f.x !== undefined && f.y !== undefined) {
    const rect = { x: f.x, y: f.y, width, height };
    if (workAreas.some((a) => intersectsEnough(rect, a))) return rect;
  }
  return { width, height };
}

const HEX = /^#[0-9a-fA-F]{6}$/;
export const validateBarColor = (v: unknown): string | null =>
  typeof v === "string" && HEX.test(v) ? v.toLowerCase() : null;

/** Caption-button glyph colour with enough contrast on `background` (`#rrggbb`). */
export function symbolColorFor(background: string): string {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(background.slice(i, i + 2), 16) / 255) as [
    number,
    number,
    number,
  ];
  const lin = (c: number): number => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const luminance = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  return luminance > 0.4 ? "#1b1d21" : "#f2f3f5";
}

/** The smallest a pane window (the group view) may be: narrower than a note window, which needs room for an editor. */
export const PANE_WINDOW_MIN = { width: 240, height: 240 } as const;

/** The window frame: on Windows the caption buttons float over the web menubar; elsewhere the native frame. */
export function frameOptions(
  platform: NodeJS.Platform,
  dark: boolean,
): BrowserWindowConstructorOptions {
  if (platform !== "win32") return {};
  const color = dark ? "#252a30" : "#f7f8fa";
  return {
    titleBarStyle: "hidden",
    titleBarOverlay: { color, symbolColor: symbolColorFor(color), height: OVERLAY_HEIGHT },
  };
}
