import { describe, expect, it } from "vitest";
import { memoryPluginDb } from "./idb";
import { PluginRegistry } from "./registry";
import { buildPackage } from "./helpers.test-util";

describe("plugin records written before API 1.1", () => {
  it("load with an empty netUser list and can be enabled and read back", async () => {
    const db = memoryPluginDb();
    const registry = new PluginRegistry(db, undefined, () => 1000);
    const r = await registry.install(await buildPackage({ permissions: ["storage"] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // The shape an older web version stored: no `netUser` in the manifest.
    const oldManifest: Partial<typeof r.plugin.manifest> = { ...r.plugin.manifest };
    delete oldManifest.netUser;
    await db.plugins.put(r.plugin.id, {
      ...r.plugin,
      manifest: oldManifest as typeof r.plugin.manifest,
    });

    expect((await registry.get(r.plugin.id))?.manifest.netUser).toEqual([]);
    expect((await registry.list())[0]?.manifest.netUser).toEqual([]);
    expect(await registry.enable(r.plugin.id)).toBe("ok");
    const bundle = await registry.readBundle(r.plugin.id);
    expect(bundle.ok).toBe(true);
  });
});
