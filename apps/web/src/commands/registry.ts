// Command registry: one definition drives the menubar, the shortcut dialog and (later) toolbar and palette.
// Titles are functions so t() is evaluated at render time and follows the UI language.
import type { KeyBinding } from "./keymap";
import { noteCommandUse } from "./usage";
import { isHiddenInDemo, isHiddenMenuInDemo } from "../demo/flags";

export interface Command {
  id: string;
  title: () => string;
  /** One line shown under the title in menus, for commands whose name does not explain itself. */
  description?: () => string;
  /** One spec or several alternatives; the first is shown first. */
  shortcut?: string | readonly string[];
  run: () => void | Promise<void>;
  enabled?: () => boolean;
  /** Menu item shows a check mark (toggles). */
  checked?: () => boolean;
  /** Key handled in the capture phase, also in text fields and dialogs (UI zoom). */
  capture?: boolean;
  /** Shortcut is shown but handled elsewhere (e.g. by the editor), so no global binding is made. */
  displayOnly?: boolean;
  /** While disabled, the key is not taken and falls through to the page (e.g. Alt+Enter with no suggestion). Others keep swallowing it. */
  fallThroughWhenDisabled?: boolean;
}

export interface MenuDef {
  id: string;
  title: () => string;
  order: number;
}

const commands = new Map<string, Command>();
const menus = new Map<string, MenuDef>();
// "-" is a separator. Each entry carries the object of the registration that added it, so unregistering removes exactly those.
const menuItems = new Map<string, { id: string; owner: object }[]>();
const listeners = new Set<() => void>();
let revision = 0;

const bump = (): void => {
  revision++;
  listeners.forEach((fn) => fn());
};

export const subscribeRegistry = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
export const registryRevision = (): number => revision;

export function registerCommand(c: Command): () => void {
  // The demo build leaves out what needs a network, another window or a download (dropped from a normal build).
  if (import.meta.env.VITE_DEMO === "1" && isHiddenInDemo(c.id)) return () => undefined;
  commands.set(c.id, c);
  bump();
  return () => {
    if (commands.get(c.id) === c) commands.delete(c.id);
    bump();
  };
}

/** Returns an unregister function (for menus that exist only while a feature is available). */
export function registerMenu(m: MenuDef): () => void {
  if (import.meta.env.VITE_DEMO === "1" && isHiddenMenuInDemo(m.id)) return () => undefined;
  menus.set(m.id, m);
  bump();
  return () => {
    if (menus.get(m.id) === m) menus.delete(m.id);
    bump();
  };
}

/** Returns an unregister function that removes exactly the entries this call added (a second call does nothing). */
export function registerMenuItems(menuId: string, ids: readonly string[]): () => void {
  const owner = {};
  menuItems.set(menuId, [...(menuItems.get(menuId) ?? []), ...ids.map((id) => ({ id, owner }))]);
  bump();
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const rest = (menuItems.get(menuId) ?? []).filter((e) => e.owner !== owner);
    if (rest.length) menuItems.set(menuId, rest);
    else menuItems.delete(menuId);
    bump();
  };
}

export const getCommand = (id: string): Command | undefined => commands.get(id);
export const listCommands = (): Command[] => [...commands.values()];
export const listMenus = (): MenuDef[] => [...menus.values()].sort((a, b) => a.order - b.order);

export const shortcutSpecs = (c: Command): readonly string[] =>
  c.shortcut === undefined ? [] : typeof c.shortcut === "string" ? [c.shortcut] : c.shortcut;

export const isEnabled = (c: Command): boolean => (c.enabled ? c.enabled() : true);

export interface MenuEntry {
  command: Command | null; // null = separator
}

/** Menu content: unknown ids skipped, separators never leading, trailing or doubled. */
export function menuEntries(menuId: string): MenuEntry[] {
  const out: MenuEntry[] = [];
  for (const { id } of menuItems.get(menuId) ?? []) {
    if (id === "-") {
      if (out.length && out[out.length - 1]!.command) out.push({ command: null });
      continue;
    }
    const command = commands.get(id);
    if (command) out.push({ command });
  }
  if (out.length && !out[out.length - 1]!.command) out.pop();
  return out;
}

export function keyBindings(): KeyBinding[] {
  const out: KeyBinding[] = [];
  for (const c of commands.values()) {
    const specs = shortcutSpecs(c);
    if (!specs.length || c.displayOnly) continue;
    out.push({ id: c.id, specs, capture: c.capture });
  }
  return out;
}

/** The bindings to match now: a command that opted in with fallThroughWhenDisabled drops out while disabled; all others stay bound. */
export function activeKeyBindings(): KeyBinding[] {
  return keyBindings().filter((b) => {
    const c = commands.get(b.id);
    return c !== undefined && (!c.fallThroughWhenDisabled || isEnabled(c));
  });
}

/** Run a command by id if it exists and is enabled. A failing command is logged, never thrown. */
export async function runCommand(id: string): Promise<boolean> {
  const c = commands.get(id);
  if (!c || !isEnabled(c)) return false;
  try {
    await c.run();
    noteCommandUse(id);
    return true;
  } catch (err) {
    console.warn(`command ${id} failed`, err);
    return false;
  }
}

/** Test hook. */
export function resetRegistryForTests(): void {
  commands.clear();
  menus.clear();
  menuItems.clear();
  listeners.clear();
  revision = 0;
}
