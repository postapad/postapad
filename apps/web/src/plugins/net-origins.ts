// A synchronous memory of "these origins are granted to enabled plugins", written whenever the grants change. The
// desktop shell's request filter is told this list once as the page starts (desktop-net.ts); the web page does not use
// it for its connect lock any more: plugin requests are made by the net frame (net/plugin-net-frame.ts), whose own
// policy is rebuilt live from the loader's grants. It only widens what a page may contact; the grant itself, and the
// check of every request against the manifest and the grant, stay in the plugin runtime (independent checks). Safe
// mode admits nothing.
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

/**
 * What the connect lock admits for the granted origins: each origin itself (for `net.fetch`) and, for `net.socket`, the
 * WebSocket form of it (`wss:` for an https origin, `ws:` for a local http origin). `https:` does not cover `wss:` in the
 * CSP scheme-matching rules, so the socket origin is listed itself. Both come from the same grant.
 */
export function pluginConnectOrigins(): string[] {
  return connectFormsOf(pluginNetOrigins());
}

/** Each origin itself and its WebSocket form (`wss:` for https, `ws:` for local http), sorted and without duplicates. */
export function connectFormsOf(origins: readonly string[]): string[] {
  const out = new Set<string>();
  for (const o of origins) {
    out.add(o);
    out.add(o.replace(/^https:/, "wss:").replace(/^http:/, "ws:"));
  }
  return [...out].sort();
}
