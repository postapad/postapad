// The network origins that users chose for plugins (`netUser` slots, `net.requestOrigin`): one origin per plugin and
// slot, kept on this device in the plugin database next to the plugin's data, never in the vault or in exports. The
// loader turns them into granted origins; a change tells its listeners, which revoke what the old origin allowed.
import { dataKey, dataPrefix, type Kv } from "./idb";
import { INTERNAL_KEY_PREFIX } from "./storage";

const SLOT = `${INTERNAL_KEY_PREFIX}netuser:`;

export interface UserOriginChange {
  pluginId: string;
  slot: string;
  previous: string | null;
  current: string | null;
}

export class UserOrigins {
  private readonly listeners = new Set<(c: UserOriginChange) => void>();

  constructor(private readonly kv: Kv<unknown>) {}

  async get(pluginId: string, slot: string): Promise<string | null> {
    const v = await this.kv.get(dataKey(pluginId, SLOT + slot));
    return typeof v === "string" ? v : null;
  }

  /** Slot id → origin of one plugin. */
  async list(pluginId: string): Promise<Record<string, string>> {
    const prefix = dataPrefix(pluginId) + SLOT;
    const out: Record<string, string> = {};
    for (const [k, v] of await this.kv.entries(prefix)) {
      if (typeof v === "string") out[k.slice(prefix.length)] = v;
    }
    return out;
  }

  async set(pluginId: string, slot: string, origin: string): Promise<void> {
    const previous = await this.get(pluginId, slot);
    await this.kv.put(dataKey(pluginId, SLOT + slot), origin);
    if (previous !== origin) this.emit({ pluginId, slot, previous, current: origin });
  }

  async remove(pluginId: string, slot: string): Promise<void> {
    const previous = await this.get(pluginId, slot);
    if (previous === null) return;
    await this.kv.delete(dataKey(pluginId, SLOT + slot));
    this.emit({ pluginId, slot, previous, current: null });
  }

  /** Every origin of a plugin (it was uninstalled, or its data was removed). */
  async removeAll(pluginId: string): Promise<void> {
    for (const slot of Object.keys(await this.list(pluginId))) await this.remove(pluginId, slot);
  }

  subscribe(fn: (c: UserOriginChange) => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  private emit(c: UserOriginChange): void {
    for (const fn of [...this.listeners]) fn(c);
  }
}
