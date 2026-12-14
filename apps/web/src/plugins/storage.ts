// A plugin's own data (`storage.get/set/delete/list`, docs/PLUGINS.md section 10): JSON values under string keys, a
// quota per plugin, never inside notes. Data is stored through the `Kv` interface, so a vault-file backed store can be
// swapped in later without touching the broker. Uninstalling keeps the data; "Remove plugin data" clears it.
import {
  STORAGE_QUOTA_BYTES,
  RpcFailure,
  type JsonValue,
  type StorageScope,
} from "@postapad/plugin-api";
import type { SecretStore, WrappedSecretStore } from "../ai/secret-store";
import { dataKey, dataPrefix, type Kv } from "./idb";

/** Quota of a plugin's device-only store. */
export const DEVICE_QUOTA_BYTES = 256 * 1024;
/**
 * Entries of the app's own bookkeeping start with this character in the data store. A plugin's storage keys never can
 * (control characters are refused), so the two never meet; listings and the quota leave them out.
 */
export const INTERNAL_KEY_PREFIX = "\u0001";
const DEVICE_MARK = `${INTERNAL_KEY_PREFIX}device`;
const deviceSecretName = (pluginId: string): string => `plugin-data:${pluginId}`;

/** Where the device store keeps its data: sealed records of the device's secret store. */
export interface DeviceStoreOptions {
  /** A store that can tell "nothing there" from "there but unreadable" has `read` (the sealed store does). */
  secrets: SecretStore & Partial<Pick<WrappedSecretStore, "read">>;
  quota?: number;
}

const encoder = new TextEncoder();
const utf8Length = (s: string): number => encoder.encode(s).length;

/** Bytes a stored entry counts against the quota: its key plus its JSON text. */
function entrySize(key: string, value: unknown): number {
  return utf8Length(key) + utf8Length(JSON.stringify(value));
}

export class PluginStorage {
  /** Bytes in use per plugin, loaded on first use and kept in step with this object's own writes. */
  private readonly usage = new Map<string, Map<string, number>>();

  /** Device store writes of one plugin run one after the other (read, change, seal, store). */
  private readonly deviceTails = new Map<string, Promise<unknown>>();

  constructor(
    private readonly data: Kv<unknown>,
    private readonly quota: number = STORAGE_QUOTA_BYTES,
    private readonly device: DeviceStoreOptions | null = null,
  ) {}

  // ---- the device store (`scope: "device"`): one sealed record per plugin, never in the vault, sync or exports

  private deviceSerial<T>(pluginId: string, op: () => Promise<T>): Promise<T> {
    const run = (this.deviceTails.get(pluginId) ?? Promise.resolve()).then(op, op);
    this.deviceTails.set(
      pluginId,
      run.catch(() => undefined),
    );
    return run;
  }

  private async deviceRead(pluginId: string): Promise<Record<string, JsonValue>> {
    if (!this.device) throw new RpcFailure("unavailable", "no device storage");
    const name = deviceSecretName(pluginId);
    let raw: string | null;
    try {
      if (this.device.secrets.read) {
        const r = await this.device.secrets.read(name);
        // A record that exists but cannot be opened is never treated as empty: the next write would replace it and lose the stored data.
        if (r.kind === "unreadable") throw new RpcFailure("failed", "device storage is damaged");
        raw = r.kind === "ok" ? r.value : null;
      } else raw = await this.device.secrets.get(name);
    } catch (e) {
      if (e instanceof RpcFailure) throw e;
      throw new RpcFailure("failed", "device storage is not readable");
    }
    if (raw === null) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new RpcFailure("failed", "device storage is damaged");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new RpcFailure("failed", "device storage is damaged");
    }
    return parsed as Record<string, JsonValue>;
  }

  private async deviceWrite(pluginId: string, all: Record<string, JsonValue>): Promise<void> {
    if (!this.device) throw new RpcFailure("unavailable", "no device storage");
    try {
      if (Object.keys(all).length === 0) {
        await this.device.secrets.remove(deviceSecretName(pluginId));
        await this.data.delete(dataKey(pluginId, DEVICE_MARK));
        return;
      }
      await this.device.secrets.set(deviceSecretName(pluginId), JSON.stringify(all));
      // Remembers that this plugin has device data, so "Remove plugin data" finds it even after an uninstall.
      await this.data.put(dataKey(pluginId, DEVICE_MARK), 1);
    } catch {
      throw new RpcFailure("failed", "device storage is not writable");
    }
  }

  async getIn(
    scope: StorageScope | undefined,
    pluginId: string,
    key: string,
  ): Promise<JsonValue | null> {
    if (scope !== "device") return this.get(pluginId, key);
    return this.deviceSerial(pluginId, async () => (await this.deviceRead(pluginId))[key] ?? null);
  }

  async setIn(
    scope: StorageScope | undefined,
    pluginId: string,
    key: string,
    value: JsonValue,
  ): Promise<void> {
    if (scope !== "device") return this.set(pluginId, key, value);
    const quota = this.device?.quota ?? DEVICE_QUOTA_BYTES;
    return this.deviceSerial(pluginId, async () => {
      const all = await this.deviceRead(pluginId);
      all[key] = value;
      let total = 0;
      for (const [k, v] of Object.entries(all)) total += entrySize(k, v);
      if (total > quota) throw new RpcFailure("quota", `limit ${String(quota)} bytes`);
      await this.deviceWrite(pluginId, all);
    });
  }

  async deleteIn(scope: StorageScope | undefined, pluginId: string, key: string): Promise<void> {
    if (scope !== "device") return this.delete(pluginId, key);
    return this.deviceSerial(pluginId, async () => {
      const all = await this.deviceRead(pluginId);
      if (!(key in all)) return;
      Reflect.deleteProperty(all, key);
      await this.deviceWrite(pluginId, all);
    });
  }

  async listIn(scope: StorageScope | undefined, pluginId: string, prefix = ""): Promise<string[]> {
    if (scope !== "device") return this.list(pluginId, prefix);
    return this.deviceSerial(pluginId, async () =>
      Object.keys(await this.deviceRead(pluginId))
        .filter((k) => k.startsWith(prefix))
        .sort(),
    );
  }

  private async sizes(pluginId: string): Promise<Map<string, number>> {
    let m = this.usage.get(pluginId);
    if (!m) {
      m = new Map();
      const prefix = dataPrefix(pluginId);
      for (const [k, v] of await this.data.entries(prefix)) {
        if (k.startsWith(prefix + INTERNAL_KEY_PREFIX)) continue;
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
    return keys
      .map((k) => k.slice(own.length))
      .filter((k) => !k.startsWith(INTERNAL_KEY_PREFIX))
      .sort();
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
    if (this.device) {
      await this.deviceSerial(pluginId, () =>
        this.device!.secrets.remove(deviceSecretName(pluginId)),
      );
    }
  }
}
