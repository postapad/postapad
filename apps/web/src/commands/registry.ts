// Command registry: one definition drives the menubar, the shortcut dialog and (later) toolbar and palette.
// Titles are functions so t() is evaluated at render time and follows the UI language.
import type { KeyBinding } from "./keymap";
import { noteCommandUse } from "./usage";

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
}

export interface MenuDef {
  id: string;
  title: () => string;
  order: number;
}

const commands = new Map<string, Command>();
const menus = new Map<string, MenuDef>();
const menuItems = new Map<string, string[]>(); // "-" is a separator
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
  commands.set(c.id, c);
  bump();
  return () => {
    if (commands.get(c.id) === c) commands.delete(c.id);
    bump();
  };
}

export function registerMenu(m: MenuDef): void {
  menus.set(m.id, m);
  bump();
}

export function registerMenuItems(menuId: string, ids: readonly string[]): void {
  menuItems.set(menuId, [...(menuItems.get(menuId) ?? []), ...ids]);
  bump();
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
  for (const id of menuItems.get(menuId) ?? []) {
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
