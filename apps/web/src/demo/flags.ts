// The demo build (VITE_DEMO=1): a copy of the app that keeps nothing and makes no network request, made for the
// interactive figures on the project's website. Everything demo-only sits behind this flag, so normal builds drop it.

/** True in the demo build only. The check is static, so a normal build removes every branch behind it. */
export const isDemo = (): boolean => import.meta.env.VITE_DEMO === "1";

export const SCENES = [
  "empty",
  "editor",
  "palette",
  "panels",
  "board",
  "dates",
  "labels",
  "search",
  "settings",
  "dashboard",
] as const;
export type SceneName = (typeof SCENES)[number];
export type DemoLang = "en" | "ko";
export type DemoTheme = "light" | "dark";
export type DemoStyle = "cubical" | "classic";

export interface DemoParams {
  scene: SceneName;
  lang: DemoLang;
  theme: DemoTheme;
  style: DemoStyle;
}

const pick = <T extends string>(value: string | null, allowed: readonly T[]): T | null =>
  allowed.find((a) => a === value) ?? null;

/**
 * `?scene=<name>&lang=en|ko&theme=light|dark[&style=cubical|classic]`. Anything else falls back to the default
 * (the `classic` style for the settings scene); values are validated and never echoed into the page.
 */
export function parseParams(search: string, prefersDark: boolean): DemoParams {
  const q = new URLSearchParams(search);
  const scene = pick(q.get("scene"), SCENES) ?? "editor";
  return {
    scene,
    lang: pick(q.get("lang"), ["en", "ko"] as const) ?? "en",
    theme: pick(q.get("theme"), ["light", "dark"] as const) ?? (prefersDark ? "dark" : "light"),
    style:
      pick(q.get("style"), ["cubical", "classic"] as const) ??
      (scene === "settings" ? "classic" : "cubical"),
  };
}

let params: DemoParams | null = null;
/** The parameters of this page, read once. */
export function demoParams(): DemoParams {
  params ??= parseParams(
    window.location.search,
    typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches,
  );
  return params;
}

/**
 * Commands that end in a network call, a new window, a download or a dead end in a page that keeps nothing.
 * Attachments are not among them: the memory backend holds the files, and they are gone with the page.
 */
const HIDDEN_PREFIXES = [
  "ai.",
  "git.",
  "profile.",
  "window.",
  // Every export ends in a download.
  "file.export",
  // Sending to and receiving from paired devices, and live co-editing, go through the relay (or the camera).
  "share.",
  "collab.",
  // Restarting in or out of safe mode reloads the page, which empties the demo.
  "plugins.",
] as const;
const HIDDEN_IDS: ReadonlySet<string> = new Set([
  "help.checkUpdates",
  "app.reload",
  "file.open.flagmark", // opens another website
  "file.save",
  "file.print",
]);

/** Whether a command is left out of the demo (never registered, so no menu, palette or shortcut reaches it). */
export function isHiddenInDemo(id: string): boolean {
  // Anything that opens or moves a window is hidden by name, so a new window command is covered without a list edit.
  return HIDDEN_IDS.has(id) || HIDDEN_PREFIXES.some((p) => id.startsWith(p)) || /window/i.test(id);
}

/** Menus that would hold only hidden commands. */
const HIDDEN_MENUS: ReadonlySet<string> = new Set(["window"]);

/** Whether a menu is left out of the demo. */
export const isHiddenMenuInDemo = (id: string): boolean => HIDDEN_MENUS.has(id);
