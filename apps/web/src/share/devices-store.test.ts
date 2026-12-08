// Paired-devices store over a memory backend (the IndexedDB backend is covered by e2e/share-identity.spec.ts).
import { describe, expect, it, vi } from "vitest";
import {
  DEVICE_NAME_MAX,
  DeviceConflictError,
  createDevicesStore,
  normalizeDeviceName,
  type DevicesBackend,
  type PairRecord,
} from "./devices-store";

function memoryBackend(): DevicesBackend & { stores: Map<string, Map<string, unknown>> } {
  const stores = new Map<string, Map<string, unknown>>();
  const s = (name: string): Map<string, unknown> => {
    let m = stores.get(name);
    if (!m) stores.set(name, (m = new Map<string, unknown>()));
    return m;
  };
  return {
    stores,
    get: async (store, key) => s(store).get(key),
    getAll: async (store) => [...s(store).values()],
    put: async (store, key, value) => {
      s(store).set(key, structuredClone(value));
    },
    delete: async (store, key) => {
      s(store).delete(key);
    },
    update: async (store, key, next) => {
      const v = next(s(store).get(key));
      if (v !== undefined) s(store).set(key, structuredClone(v));
    },
  };
}

const key = (fill: number) => new Uint8Array(32).fill(fill);
const id = (c: string) => c.repeat(26);

const record = (over: Partial<PairRecord> = {}): PairRecord => ({
  deviceId: id("a"),
  name: "Phone",
  noisePublic: key(1),
  agePublic: key(2),
  pairedAt: 1000,
  via: "code",
  lastSeen: null,
  ...over,
});

const setup = () => {
  const backend = memoryBackend();
  return { backend, store: createDevicesStore(backend, null) };
};

describe("device names", () => {
  const cp = (...c: number[]) => String.fromCodePoint(...c);
  it("drops control and bidi characters, collapses spaces and keeps Korean and emoji sequences", () => {
    expect(normalizeDeviceName("  My" + cp(0x0a) + "Phone" + cp(0x09) + " ")).toBe("My Phone");
    expect(normalizeDeviceName("evil" + cp(0x202e) + "gnp.exe")).toBe("evil gnp.exe");
    expect(normalizeDeviceName("회사 노트북")).toBe("회사 노트북");
    const family = cp(0x1f469, 0x200d, 0x1f467);
    expect(normalizeDeviceName(family)).toBe(family);
    expect(normalizeDeviceName(cp(0x00) + "  " + cp(0x200b))).toBeNull();
  });

  it("cuts long names by characters, not UTF-16 units", () => {
    const long = cp(0x1f600).repeat(DEVICE_NAME_MAX + 5);
    expect(Array.from(normalizeDeviceName(long) ?? "")).toHaveLength(DEVICE_NAME_MAX);
  });
});

describe("paired devices", () => {
  it("saves, lists oldest first, gets and finds by Noise key", async () => {
    const { store } = setup();
    await store.save(record({ deviceId: id("b"), pairedAt: 2000, noisePublic: key(3) }));
    await store.save(record());
    expect((await store.list()).map((r) => r.deviceId)).toEqual([id("a"), id("b")]);
    expect((await store.get(id("b")))?.pairedAt).toBe(2000);
    expect(await store.get(id("c"))).toBeNull();
    expect((await store.findByNoiseKey(key(3)))?.deviceId).toBe(id("b"));
    expect(await store.findByNoiseKey(key(9))).toBeNull();
  });

  it("refreshes the record when the same device (same key) pairs again, and removes only on request", async () => {
    const { store } = setup();
    await store.save(record({ lastSeen: 7 }));
    await store.save(record({ name: "New phone", via: "qr-mutual", pairedAt: 5000 }));
    const list = await store.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      name: "New phone",
      via: "qr-mutual",
      pairedAt: 1000,
      lastSeen: 7,
    });
    await store.remove(id("a"));
    expect(await store.list()).toEqual([]);
  });

  it("refuses a pairing that claims the id of a device with a different key, and changes nothing", async () => {
    const { store } = setup();
    await store.save(record());
    const intruder = record({ name: "Laptop", noisePublic: key(5), agePublic: key(6) });
    const err = await store.save(intruder).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeviceConflictError);
    expect((err as DeviceConflictError).existing.name).toBe("Phone");
    expect((err as DeviceConflictError).incoming.name).toBe("Laptop");
    const list = await store.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: "Phone" });
    expect(Array.from(list[0]!.noisePublic)).toEqual(Array.from(key(1)));
  });

  it("refuses a different id that carries the key of a paired device", async () => {
    const { store } = setup();
    await store.save(record());
    await expect(store.save(record({ deviceId: id("b"), name: "Clone" }))).rejects.toBeInstanceOf(
      DeviceConflictError,
    );
    expect(await store.list()).toHaveLength(1);
  });

  it("replaces a clashing device only when asked to", async () => {
    const { store } = setup();
    await store.save(record());
    await store.save(record({ deviceId: id("c"), name: "Other", noisePublic: key(8) }));
    await store.replace(record({ name: "Laptop", noisePublic: key(5) }));
    const names = (await store.list()).map((r) => r.name).sort();
    expect(names).toEqual(["Laptop", "Other"]);
    expect(await store.findByNoiseKey(key(1))).toBeNull();
    expect((await store.findByNoiseKey(key(5)))?.deviceId).toBe(id("a"));
  });

  it("refuses malformed records", async () => {
    const { store } = setup();
    const bad: Partial<PairRecord>[] = [
      { deviceId: "short" },
      { deviceId: id("A") },
      { name: " " },
      { noisePublic: new Uint8Array(31) },
      { agePublic: new Uint8Array(33) },
      { via: "email" as PairRecord["via"] },
      { pairedAt: Number.NaN },
      { lastSeen: -1 },
    ];
    for (const b of bad) await expect(store.save(record(b))).rejects.toThrow();
    expect(await store.list()).toEqual([]);
  });

  it("stores the cleaned name and only public keys", async () => {
    const { backend, store } = setup();
    await store.save(record({ name: "  Laptop\n" }));
    const stored = backend.stores.get("pairs")?.get(id("a")) as Record<string, unknown>;
    expect(stored.name).toBe("Laptop");
    expect(Object.keys(stored).sort()).toEqual(
      ["agePublic", "deviceId", "lastSeen", "name", "noisePublic", "pairedAt", "via"].sort(),
    );
  });

  it("skips damaged stored records without deleting them", async () => {
    const { backend, store } = setup();
    await store.save(record());
    backend.stores.get("pairs")?.set("junk", { deviceId: 7 });
    expect((await store.list()).map((r) => r.deviceId)).toEqual([id("a")]);
    expect(backend.stores.get("pairs")?.has("junk")).toBe(true);
  });

  it("moves last seen forward only, and ignores unknown devices", async () => {
    const { store } = setup();
    await store.save(record());
    await store.markSeen(id("a"), 5000);
    await store.markSeen(id("a"), 4000);
    expect((await store.get(id("a")))?.lastSeen).toBe(5000);
    await store.markSeen(id("z"), 6000);
    expect(await store.get(id("z"))).toBeNull();
  });

  it("keeps this device's own name, cleaned, and clears it with an empty name", async () => {
    const { store } = setup();
    expect(await store.ownName()).toBeNull();
    expect(await store.setOwnName("  Desk  PC ")).toBe("Desk PC");
    expect(await store.ownName()).toBe("Desk PC");
    expect(await store.setOwnName("   ")).toBeNull();
    expect(await store.ownName()).toBeNull();
  });

  it("tells listeners about every change until they unsubscribe", async () => {
    const { store } = setup();
    const l = vi.fn();
    const off = store.subscribe(l);
    await store.save(record());
    await store.markSeen(id("a"), 10);
    await store.markSeen(id("a"), 5); // no change
    await store.setOwnName("Me");
    await store.remove(id("a"));
    expect(l).toHaveBeenCalledTimes(4);
    off();
    await store.save(record());
    expect(l).toHaveBeenCalledTimes(4);
  });
});
