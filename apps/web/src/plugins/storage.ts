// A plugin's own data (`storage.get/set/delete/list`, docs/PLUGINS.md section 10): JSON values under string keys, a
// quota per plugin, never inside notes. Data is stored through the `Kv` interface, so a vault-file backed store can be
// swapped in later without touching the broker. Uninstalling keeps the data; "Remove plugin data" clears it.
import { STORAGE_QUOTA_BYTES, RpcFailure, type JsonValue } from "@postapad/plugin-api";
import { dataKey, dataPrefix, type Kv } from "./idb";

const encoder = new TextEncoder();
const utf8Length = (s: string): number => encoder.encode(s).length;

/** Bytes a stored entry counts against the quota: its key plus its JSON text. */
function entrySize(key: string, value: unknown): number {
  return utf8Length(key) + utf8Length(JSON.stringify(value));
}

export class PluginStorage {
  /** Bytes in use per plugin, loaded on first use and kept in step with this object's own writes. */
  private readonly usage = new Map<string, Map<string, number>>();

  constructor(
    private readonly data: Kv<unknown>,
    private readonly quota: number = STORAGE_QUOTA_BYTES,
  ) {}

  private async sizes(pluginId: string): Promise<Map<string, number>> {
    let m = this.usage.get(pluginId);
    if (!m) {
      m = new Map();
      const prefix = dataPrefix(pluginId);
      for (const [k, v] of await this.data.entries(prefix)) {
        m.set(k.slice(prefix.length), entrySize(k.slice(prefix.length), v));
      }
      // Another call may have filled it while this one read.
      this.usage.set(pluginId, this.usage.get(pluginId) ?? m);
      m = this.usage.get(pluginId)!;
    }
    return m;
  }

  async get(pluginId: string, key: string): Promise<JsonValue | null> {
    const v = await this.data.get(dataKey(pluginId, key));
    return v === undefined ? null : (v as JsonValue);
  }

  /** Throws RpcFailure `quota` when the plugin's data would exceed the quota. */
  async set(pluginId: string, key: string, value: JsonValue): Promise<void> {
    const sizes = await this.sizes(pluginId);
    const size = entrySize(key, value);
    let total = size;
    for (const [k, n] of sizes) if (k !== key) total += n;
    if (total > this.quota) throw new RpcFailure("quota", `limit ${String(this.quota)} bytes`);
    await this.data.put(dataKey(pluginId, key), value);
    sizes.set(key, size);
  }

  async delete(pluginId: string, key: string): Promise<void> {
    await this.data.delete(dataKey(pluginId, key));
    (await this.sizes(pluginId)).delete(key);
  }

  /** Keys that start with `prefix`, sorted. */
  async list(pluginId: string, prefix = ""): Promise<string[]> {
    const own = dataPrefix(pluginId);
    const keys = await this.data.keys(own + prefix);
    return keys.map((k) => k.slice(own.length)).sort();
  }

  /** Bytes the plugin's data uses now. */
  async used(pluginId: string): Promise<number> {
    let total = 0;
    for (const n of (await this.sizes(pluginId)).values()) total += n;
    return total;
  }

  /** Ids of every plugin that has data stored here, installed or not (data outlives an uninstall). */
  async owners(): Promise<string[]> {
    const ids = new Set<string>();
    for (const k of await this.data.keys()) {
      const at = k.indexOf("\u0000");
      if (at > 0) ids.add(k.slice(0, at));
    }
    return [...ids].sort();
  }

  /** "Remove plugin data": everything the plugin stored. */
  async clear(pluginId: string): Promise<void> {
    await this.data.deletePrefix(dataPrefix(pluginId));
    this.usage.delete(pluginId);
  }
}
