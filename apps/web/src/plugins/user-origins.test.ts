// The origins users chose for plugin slots: stored per device, announced when they change, gone with the plugin, and
// handed to the connect lock and the desktop shell's declaration through the persisted origin list.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopPlugins } from "@postapad/core";
import { declareDesktopPluginNet, resetDesktopPluginNetForTests } from "./desktop-net";
import { memoryPluginDb } from "./idb";
import { pluginConnectOrigins, setPluginNetOrigins } from "./net-origins";
import { PluginRegistry } from "./registry";
import { buildPackage } from "./helpers.test-util";
import { UserOrigins, type UserOriginChange } from "./user-origins";

afterEach(() => {
  resetDesktopPluginNetForTests();
  vi.unstubAllGlobals();
});

describe("UserOrigins", () => {
  it("keeps one origin per plugin and slot and announces every change", async () => {
    const o = new UserOrigins(memoryPluginDb().data);
    const seen: UserOriginChange[] = [];
    o.subscribe((c) => seen.push(c));
    await o.set("p", "host", "https://a.example.com");
    await o.set("p", "host", "https://a.example.com"); // unchanged: silent
    await o.set("p", "host", "https://b.example.com");
    await o.set("q", "host", "https://c.example.com");
    expect(await o.list("p")).toEqual({ host: "https://b.example.com" });
    expect(await o.get("q", "host")).toBe("https://c.example.com");
    await o.remove("p", "host");
    expect(await o.get("p", "host")).toBeNull();
    expect(seen.map((c) => [c.pluginId, c.previous, c.current])).toEqual([
      ["p", null, "https://a.example.com"],
      ["p", "https://a.example.com", "https://b.example.com"],
      ["q", null, "https://c.example.com"],
      ["p", "https://b.example.com", null],
    ]);
  });

  it("is not visible to the plugin's own storage listing", async () => {
    const db = memoryPluginDb();
    await new UserOrigins(db.data).set("p", "host", "https://a.example.com");
    const { PluginStorage } = await import("./storage");
    expect(await new PluginStorage(db.data).list("p")).toEqual([]);
  });

  it("goes away with the plugin", async () => {
    const db = memoryPluginDb();
    const registry = new PluginRegistry(db, undefined, () => 1);
    const r = await registry.install(await buildPackage());
    expect(r.ok).toBe(true);
    await registry.userOrigins.set("test-plugin", "host", "https://a.example.com");
    const gone: UserOriginChange[] = [];
    registry.userOrigins.subscribe((c) => gone.push(c));
    await registry.uninstall("test-plugin");
    expect(await registry.userOrigins.get("test-plugin", "host")).toBeNull();
    expect(gone).toEqual([
      { pluginId: "test-plugin", slot: "host", previous: "https://a.example.com", current: null },
    ]);
  });
});

describe("the connect lock list and the desktop declaration", () => {
  it("carry a user origin, with its socket form, at the next start", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    // The loader writes the granted origins (user origins included) whenever they change.
    setPluginNetOrigins(["https://fixed.example.com", "https://inbox.example.com"]);
    expect(pluginConnectOrigins()).toEqual([
      "https://fixed.example.com",
      "https://inbox.example.com",
      "wss://fixed.example.com",
      "wss://inbox.example.com",
    ]);
    const declareNet = vi.fn<DesktopPlugins["declareNet"]>(() => Promise.resolve());
    await declareDesktopPluginNet({
      declareNet,
      downloadFromUrl: () => Promise.resolve({ ok: false, error: "cancelled" }),
    });
    expect(declareNet).toHaveBeenCalledWith([
      "https://fixed.example.com",
      "https://inbox.example.com",
    ]);
    // Removed again: the next start declares and admits only the fixed origin.
    setPluginNetOrigins(["https://fixed.example.com"]);
    expect(pluginConnectOrigins()).not.toContain("wss://inbox.example.com");
  });
});
