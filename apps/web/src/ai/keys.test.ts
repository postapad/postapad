import { describe, expect, it, vi } from "vitest";
import { createWebKeyStore } from "./keys";
import { createWrappedSecretStore, type SecretBackend } from "./secret-store";

const backend = (): SecretBackend & { m: Map<string, unknown> } => {
  const m = new Map<string, unknown>();
  return {
    m,
    get: async (k) => m.get(k),
    put: async (k, v) => void m.set(k, v),
    delete: async (k) => void m.delete(k),
    add: async (k, v) => (m.has(k) ? false : (m.set(k, v), true)),
  };
};

describe("web key store", () => {
  it("keeps a session key in memory only", async () => {
    const b = backend();
    const keys = createWebKeyStore(createWrappedSecretStore(b));
    await keys.set("p", "sk-abc", false);
    expect(await keys.forRequest("p")).toBe("sk-abc");
    expect(await keys.has("p")).toBe(true);
    expect(b.m.size).toBe(0);
    // a new window/reload has no key
    expect(await createWebKeyStore(createWrappedSecretStore(b)).forRequest("p")).toBeNull();
  });

  it("remembers a key across stores when asked, and the plain key is not in storage", async () => {
    const b = backend();
    await createWebKeyStore(createWrappedSecretStore(b)).set("p", "sk-abc", true);
    const fresh = createWebKeyStore(createWrappedSecretStore(b));
    expect(await fresh.has("p")).toBe(true);
    expect(await fresh.forRequest("p")).toBe("sk-abc");
    expect(JSON.stringify([...b.m.keys()])).not.toContain("sk-abc");
  });

  it("dropping remember removes the stored copy; remove clears both", async () => {
    const b = backend();
    const keys = createWebKeyStore(createWrappedSecretStore(b));
    await keys.set("p", "k1", true);
    await keys.set("p", "k2", false);
    expect(await createWebKeyStore(createWrappedSecretStore(b)).has("p")).toBe(false);
    await keys.set("p", "k3", true);
    await keys.remove("p");
    expect(await keys.has("p")).toBe(false);
    expect(await keys.forRequest("p")).toBeNull();
  });

  it("never writes a key to localStorage", async () => {
    const ls = new Map<string, string>();
    const prev = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { setItem: (k: string, v: string) => ls.set(k, v), getItem: () => null },
    });
    try {
      const keys = createWebKeyStore(createWrappedSecretStore(backend()));
      await keys.set("p", "sk-zzz", true);
      expect(ls.size).toBe(0);
    } finally {
      if (prev) Object.defineProperty(globalThis, "localStorage", prev);
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });

  it("a read overtaken by remove or set never restores the old key", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const store = {
      has: async () => true,
      get: async () => {
        await gate;
        return "old-key";
      },
      set: async () => undefined,
      remove: async () => undefined,
    };
    const keys = createWebKeyStore(store);
    const read = keys.forRequest("p");
    await keys.remove("p");
    release();
    expect(await read).toBeNull();
    expect(await keys.forRequest("p")).toBe("old-key"); // a later, fresh read may load it again

    const keys2 = createWebKeyStore(store);
    const read2 = keys2.forRequest("q");
    await keys2.set("q", "new-key", false);
    expect(await read2).toBe("new-key");
    expect(await keys2.forRequest("q")).toBe("new-key");
  });

  it("with remember off the session key works even when removing the stored copy fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const keys = createWebKeyStore({
      has: async () => false,
      get: async () => null,
      set: async () => undefined,
      remove: async () => {
        throw new Error("idb down");
      },
    });
    await keys.set("p", "sk-1", false);
    expect(await keys.forRequest("p")).toBe("sk-1");
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
