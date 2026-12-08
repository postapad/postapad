import { describe, expect, it } from "vitest";
import { createWrappedSecretStore, type SecretBackend } from "./secret-store";

class MemBackend implements SecretBackend {
  m = new Map<string, unknown>();
  async get(k: string) {
    return this.m.get(k);
  }
  async put(k: string, v: unknown) {
    this.m.set(k, v);
  }
  async add(k: string, v: unknown) {
    if (this.m.has(k)) return false;
    this.m.set(k, v);
    return true;
  }
  async delete(k: string) {
    this.m.delete(k);
  }
}

describe("wrapped secret store", () => {
  it("round-trips and never stores the plain value", async () => {
    const b = new MemBackend();
    const s = createWrappedSecretStore(b);
    await s.set("ai:p", "sk-secret-123");
    expect(await s.has("ai:p")).toBe(true);
    expect(await s.get("ai:p")).toBe("sk-secret-123");
    const dump = JSON.stringify(
      [...b.m.entries()].map(([k, v]) => [k, v instanceof Object ? Object.keys(v) : v]),
    );
    expect(dump).not.toContain("sk-secret-123");
    const rec = b.m.get("secret:ai:p") as { data: ArrayBuffer };
    expect(new TextDecoder().decode(rec.data)).not.toContain("sk-secret");
  });

  it("reuses the stored wrapping key across instances and survives remove", async () => {
    const b = new MemBackend();
    await createWrappedSecretStore(b).set("a", "one");
    const again = createWrappedSecretStore(b);
    expect(await again.get("a")).toBe("one");
    await again.remove("a");
    expect(await again.has("a")).toBe(false);
    expect(await again.get("a")).toBeNull();
  });

  it("reads an unopenable record as absent", async () => {
    const b = new MemBackend();
    const s = createWrappedSecretStore(b);
    await s.set("a", "one");
    b.m.delete("wrap-key");
    expect(await createWrappedSecretStore(b).get("a")).toBeNull();
  });

  it("two stores racing on a fresh backend end up with one wrapping key", async () => {
    const b = new MemBackend();
    const a = createWrappedSecretStore(b);
    const c = createWrappedSecretStore(b);
    await Promise.all([a.set("x", "from-a"), c.set("y", "from-c")]);
    expect(await a.get("y")).toBe("from-c");
    expect(await c.get("x")).toBe("from-a");
  });

  it("drops a stale cached wrapping key when the stored one differs", async () => {
    const b = new MemBackend();
    const a = createWrappedSecretStore(b);
    await a.set("x", "old"); // a caches key 1
    b.m.clear(); // data cleared elsewhere
    const other = createWrappedSecretStore(b);
    await other.set("x", "new"); // key 2 stored
    expect(await a.get("x")).toBe("new");
  });

  it("adds a sealed value only when the name is free", async () => {
    const b = new MemBackend();
    const s = createWrappedSecretStore(b);
    expect(await s.add("id", "first")).toBe(true);
    expect(await s.add("id", "second")).toBe(false);
    expect(await s.get("id")).toBe("first");
    const rec = b.m.get("secret:id") as { data: ArrayBuffer };
    expect(new TextDecoder().decode(rec.data)).not.toContain("first");
  });

  it("two stores adding at once keep exactly one value", async () => {
    const b = new MemBackend();
    const results = await Promise.all([
      createWrappedSecretStore(b).add("id", "a"),
      createWrappedSecretStore(b).add("id", "b"),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await createWrappedSecretStore(b).get("id")).toBe(results[0] ? "a" : "b");
  });

  it("tells absent, unreadable and readable records apart", async () => {
    const b = new MemBackend();
    const s = createWrappedSecretStore(b);
    expect(await s.read("a")).toEqual({ kind: "absent" });
    await s.set("a", "one");
    expect(await s.read("a")).toEqual({ kind: "ok", value: "one" });
    b.m.delete("wrap-key");
    expect(await createWrappedSecretStore(b).read("a")).toEqual({ kind: "unreadable" });
    b.m.set("secret:b", "plain text");
    expect(await s.read("b")).toEqual({ kind: "unreadable" });
  });
});
