// A synchronous memory of "these origins are granted to enabled plugins", so the connect lock (net/connect-lock.ts) can
// admit them at startup, before any storage can be read. It only widens what the page may contact; the grant itself,
// and the check of every request against the manifest and the grant, stay in the plugin runtime (two independent
// checks). Safe mode admits nothing.
import { isNetOrigin } from "@postapad/plugin-api";
import { pluginsLocked } from "../embeds/frame-lock";
import { names } from "../profiles/active";

export function pluginNetOrigins(): string[] {
  if (pluginsLocked()) return [];
  try {
    const raw: unknown = JSON.parse(
      globalThis.localStorage.getItem(names().pluginNetOrigins) ?? "[]",
    );
    return Array.isArray(raw) ? raw.filter((o): o is string => isNetOrigin(o)).slice(0, 100) : [];
  } catch {
    return [];
  }
}

export function setPluginNetOrigins(origins: readonly string[]): void {
  try {
    const key = names().pluginNetOrigins;
    if (origins.length === 0) globalThis.localStorage.removeItem(key);
    else globalThis.localStorage.setItem(key, JSON.stringify([...origins].sort()));
  } catch {
    /* storage unavailable: the lock then stays closed, which is the safe side */
  }
}
