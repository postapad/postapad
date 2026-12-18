import { describe, expect, it } from "vitest";
import { memoryPluginDb } from "./idb";
import { PluginRegistry } from "./registry";
import { buildPackage } from "./helpers.test-util";
import { checkStart, shrinkCeiling, startOrigins, trimCeiling, webGranted } from "./start-origins";

const A = "https://a.example.com";
const B = "https://b.example.com";

async function add(
  registry: PluginRegistry,
  id: string,
  o: { net?: string[]; netUser?: { id: string; label: string }[]; grant?: boolean; on?: boolean },
): Promise<void> {
  const r = await registry.install(
    await buildPackage({
      id,
      api: "1.1",
      permissions: ["net"],
      net: o.net ?? [],
      ...(o.netUser ? { netUser: o.netUser } : {}),
    }),
  );
  if (!r.ok) throw new Error("install");
  if (o.grant !== false) await registry.grants.grantAll(r.plugin.manifest);
  if (o.on !== false) await registry.enable(id, undefined, true);
}

describe("startOrigins", () => {
  it("lists the origins of enabled, approved plugins that may run in a tab, and nothing else", async () => {
    const registry = new PluginRegistry(memoryPluginDb());
    await add(registry, "plugin-a", { net: [A] });
    await add(registry, "plugin-b", { net: [B], on: false });
    await add(registry, "plugin-c", { net: [B], grant: false, on: false });
    await add(registry, "plugin-d", {
      net: [B],
      netUser: [{ id: "host", label: "Host" }],
    });
    expect([...(await startOrigins(registry))]).toEqual([A]);
  });

  it("a plugin already running keeps its origin while another plugin is still loading (no order dependence)", () => {
    // Plugin A holds its origin, plugin B (bundle read still pending) holds none yet: the ceiling came from stored state.
    const ceiling = new Set([A, B]);
    expect(webGranted([A], ceiling)).toEqual([A]);
    expect(webGranted([A, "https://late.example.com"], ceiling)).toEqual([A]);
    expect(webGranted([A], null)).toEqual([]);
  });

  it("an origin that was lost does not come back until a reload", () => {
    const ceiling = new Set([A, B]);
    shrinkCeiling(ceiling, new Set([A, B]), new Set([B])); // A's plugin was turned off
    expect(webGranted([A, B], ceiling)).toEqual([B]); // turned on again: not live
    shrinkCeiling(ceiling, new Set(), new Set([A])); // nothing was lost
    expect([...ceiling]).toEqual([B]);
  });

  it("trims origins that no plugin holds after the start", () => {
    const ceiling = new Set([A, B]);
    trimCeiling(ceiling, [B, "https://other.example.com"]);
    expect([...ceiling]).toEqual([B]);
    trimCeiling(ceiling, []);
    expect(ceiling.size).toBe(0);
  });

  it("checkStart gives the same answer to startOrigins for each kind of plugin", async () => {
    const registry = new PluginRegistry(memoryPluginDb());
    await add(registry, "plugin-ok", { net: [A] });
    await add(registry, "plugin-nogrant", { net: [B], grant: false });
    const kinds: Record<string, string> = {};
    for (const p of await registry.list()) {
      kinds[p.id] = checkStart(p.manifest, await registry.grants.get(p.id), undefined, false).kind;
    }
    expect(kinds).toEqual({ "plugin-ok": "ok", "plugin-nogrant": "needs-consent" });
    expect([...(await startOrigins(registry))]).toEqual([A]);
    const old = await registry.list();
    const future = { ...old[0]!.manifest, api: "9.0" };
    expect(checkStart(future, undefined, undefined, false).kind).toBe("incompatible");
  });
});
