import { describe, expect, it } from "vitest";
import { memoryPluginDb } from "./idb";
import { PluginRegistry } from "./registry";
import { buildPackage } from "./helpers.test-util";
import { shrinkCeiling, startOrigins, webGranted } from "./start-origins";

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
});
