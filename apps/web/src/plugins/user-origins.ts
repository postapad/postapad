// The network origins that users chose for plugins (`netUser` slots, `net.requestOrigin`): one origin per plugin and
// slot, kept on this device in the plugin database next to the plugin's data, never in the vault or in exports. The
// loader turns them into granted origins; a change tells its listeners, which revoke what the old origin allowed. A
// change made in another tab of the same profile reaches the listeners too (a BroadcastChannel notice; the value itself
// is read from storage, never taken from the message).
import { dataKey, dataPrefix, type Kv } from "./idb";
import { INTERNAL_KEY_PREFIX } from "./storage";

const SLOT = `${INTERNAL_KEY_PREFIX}netuser:`;

export interface UserOriginChange {
  pluginId: string;
  slot: string;
  previous: string | null;
  current: string | null;
}

/** The part of a BroadcastChannel this module uses. */
export interface OriginChannel {
  postMessage(message: unknown): void;
  addEventListener(type: "message", fn: (e: MessageEvent) => void): void;
  close?(): void;
}

const cacheKey = (pluginId: string, slot: string): string => `${pluginId}\0${slot}`;

export class UserOrigins {
  private readonly listeners = new Set<(c: UserOriginChange) => void>();
  /** The origin last read or written here per plugin and slot: the `previous` of a change that comes from another tab. */
  private readonly known = new Map<string, string | null>();

  /** `channel`: the notice channel of this profile's plugin data (null: no other tab to tell). */
  constructor(
    private readonly kv: Kv<unknown>,
    private readonly channel: OriginChannel | null = null,
  ) {
    channel?.addEventListener("message", (e) => {
      void this.onRemote(e.data);
    });
  }

  async get(pluginId: string, slot: string): Promise<string | null> {
    const v = await this.kv.get(dataKey(pluginId, SLOT + slot));
    const origin = typeof v === "string" ? v : null;
    this.known.set(cacheKey(pluginId, slot), origin);
    return origin;
  }

  /** Slot id → origin of one plugin. */
  async list(pluginId: string): Promise<Record<string, string>> {
    const prefix = dataPrefix(pluginId) + SLOT;
    const out: Record<string, string> = {};
    for (const [k, v] of await this.kv.entries(prefix)) {
      if (typeof v === "string") out[k.slice(prefix.length)] = v;
    }
    for (const slot of Object.keys(out)) this.known.set(cacheKey(pluginId, slot), out[slot]!);
    return out;
  }

  async set(pluginId: string, slot: string, origin: string): Promise<void> {
    const previous = await this.get(pluginId, slot);
    await this.kv.put(dataKey(pluginId, SLOT + slot), origin);
    this.known.set(cacheKey(pluginId, slot), origin);
    this.notify(pluginId, slot);
    if (previous !== origin) this.emit({ pluginId, slot, previous, current: origin });
  }

  async remove(pluginId: string, slot: string): Promise<void> {
    const previous = await this.get(pluginId, slot);
    if (previous === null) return;
    await this.kv.delete(dataKey(pluginId, SLOT + slot));
    this.known.set(cacheKey(pluginId, slot), null);
    this.notify(pluginId, slot);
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

  /** Tells the other tabs that a slot changed (they read the value themselves). */
  private notify(pluginId: string, slot: string): void {
    try {
      this.channel?.postMessage({ pluginId, slot });
    } catch {
      /* a closed channel: the other tabs see the change at their next start */
    }
  }

  /** Another tab changed a slot: read it and tell the listeners as if it had happened here. */
  private async onRemote(data: unknown): Promise<void> {
    if (typeof data !== "object" || data === null) return;
    const { pluginId, slot } = data as { pluginId?: unknown; slot?: unknown };
    if (typeof pluginId !== "string" || typeof slot !== "string") return;
    const previous = this.known.get(cacheKey(pluginId, slot)) ?? null;
    const current = await this.get(pluginId, slot);
    if (current !== previous) this.emit({ pluginId, slot, previous, current });
  }

  private emit(c: UserOriginChange): void {
    for (const fn of [...this.listeners]) fn(c);
  }
}
