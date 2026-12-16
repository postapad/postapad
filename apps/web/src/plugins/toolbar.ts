// Plugin views shown as buttons in the top bar (manifest `views[].toolbar`, API 1.2). The user can hide one in
// Settings > Plugins; that choice is kept on this device in one prefixed key (default: shown).
import { optionalGlobal } from "../optional-env";
import { names } from "../profiles/active";

const KEY = names().pluginToolbarOff;
const listeners = new Set<() => void>();

function read(): Set<string> {
  try {
    const raw = optionalGlobal.localStorage?.getItem(KEY);
    const v: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}
let off = read();

export const subscribePluginToolbar = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

/** Forgets the hidden views of a plugin that was uninstalled. */
export function pruneToolbarOff(pluginId: string): void {
  const prefix = `plugin.${pluginId}.`;
  const keep = [...off].filter((k) => !k.startsWith(prefix));
  if (keep.length === off.size) return;
  off = new Set(keep);
  try {
    optionalGlobal.localStorage?.setItem(KEY, JSON.stringify(keep));
  } catch {
    // storage unavailable
  }
  listeners.forEach((fn) => fn());
}

/** Whether the view (`plugin.<pluginId>.<viewId>`) has its top-bar button. */
export const isToolbarShown = (viewKey: string): boolean => !off.has(viewKey);

export function setToolbarShown(viewKey: string, shown: boolean): void {
  if (shown === !off.has(viewKey)) return;
  off = new Set(off);
  if (shown) off.delete(viewKey);
  else off.add(viewKey);
  try {
    optionalGlobal.localStorage?.setItem(KEY, JSON.stringify([...off]));
  } catch {
    // storage unavailable: the choice lasts until reload
  }
  listeners.forEach((fn) => fn());
}
