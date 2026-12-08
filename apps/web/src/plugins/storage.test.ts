import { describe, expect, it } from "vitest";
import { RpcFailure } from "@postapad/plugin-api";
import { memoryPluginDb } from "./idb";
import { PluginStorage } from "./storage";

describe("PluginStorage", () => {
  it("keeps values apart per plugin and lists keys by prefix, sorted", async () => {
    const s = new PluginStorage(memoryPluginDb().data);
    await s.set("aaa", "b/2", { n: 2 });
    await s.set("aaa", "b/1", "one");
    await s.set("aaa", "c", null);
    await s.set("bbb", "b/1", "other");
    expect(await s.get("aaa", "b/1")).toBe("one");
    expect(await s.get("bbb", "b/1")).toBe("other");
    expect(await s.get("aaa", "missing")).toBeNull();
    expect(await s.list("aaa", "b/")).toEqual(["b/1", "b/2"]);
    expect(await s.list("aaa")).toEqual(["b/1", "b/2", "c"]);
    await s.delete("aaa", "b/1");
    expect(await s.list("aaa", "b/")).toEqual(["b/2"]);
  });

  it("refuses a write over the quota and counts a replaced value once", async () => {
    const s = new PluginStorage(memoryPluginDb().data, 200);
    await s.set("aaa", "k", "x".repeat(100));
    await expect(s.set("aaa", "j", "y".repeat(150))).rejects.toMatchObject({ code: "quota" });
    await s.set("aaa", "k", "z".repeat(150)); // replaces, does not add
    expect(await s.used("aaa")).toBeLessThanOrEqual(200);
    await s.delete("aaa", "k");
    await s.set("aaa", "j", "y".repeat(150));
    await expect(s.set("aaa", "k2", "x".repeat(200))).rejects.toBeInstanceOf(RpcFailure);
  });

  it("owners lists every plugin that has data", async () => {
    const s = new PluginStorage(memoryPluginDb().data);
    await s.set("bbb", "k", 1);
    await s.set("aaa", "k", 1);
    await s.set("aaa", "j", 1);
    expect(await s.owners()).toEqual(["aaa", "bbb"]);
    await s.clear("aaa");
    expect(await s.owners()).toEqual(["bbb"]);
  });

  it("clear removes only that plugin's data", async () => {
    const db = memoryPluginDb();
    const s = new PluginStorage(db.data);
    await s.set("aaa", "k", 1);
    await s.set("aaab", "k", 2);
    await s.clear("aaa");
    expect(await s.get("aaa", "k")).toBeNull();
    expect(await s.get("aaab", "k")).toBe(2);
    expect(await s.used("aaa")).toBe(0);
  });
});
