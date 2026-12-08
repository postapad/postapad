import { describe, expect, it } from "vitest";
import { memoryPluginDb } from "../idb";
import { PluginRegistry } from "../registry";
import { buildTestPackage, makeKeyPair } from "./package.test-util";
import { preparePackage } from "./prepare";

const setup = () => {
  const registry = new PluginRegistry(memoryPluginDb());
  const deps = {
    installedPlugin: (id: string) => registry.get(id),
    grant: (id: string) => registry.grants.get(id),
    retainedDataConflict: (id: string, signerKey: string | null) =>
      registry.retainedDataConflict(id, signerKey),
  };
  return { registry, deps };
};

describe("preparePackage: older versions and left-over data", () => {
  it("flags a package older than the installed one, and one that meets another publisher's data", async () => {
    const { registry, deps } = setup();
    const keys = await makeKeyPair();
    const v2 = await preparePackage(
      (await buildTestPackage({ signWith: keys, version: "2.0.0" })).bytes,
      deps,
    );
    if (!v2.ok) throw new Error("v2");
    expect(v2.prepared.downgrade).toBe(false);
    expect(v2.prepared.retainedData).toBe(false);
    await registry.install(v2.prepared.input);

    const old = await preparePackage(
      (await buildTestPackage({ signWith: keys, version: "1.0.0" })).bytes,
      deps,
    );
    expect(old.ok && old.prepared.downgrade).toBe(true);
    const same = await preparePackage(
      (await buildTestPackage({ signWith: keys, version: "2.0.0" })).bytes,
      deps,
    );
    expect(same.ok && same.prepared.downgrade).toBe(false);

    // Uninstall keeps the data; a stranger with the same id is told about it.
    const db = (
      registry as unknown as { db: { data: { put(k: string, v: unknown): Promise<void> } } }
    ).db;
    await db.data.put("test-plugin\u0000k", { a: 1 });
    await registry.uninstall("test-plugin");
    const stranger = await preparePackage(
      (await buildTestPackage({ signWith: await makeKeyPair() })).bytes,
      deps,
    );
    expect(stranger.ok && stranger.prepared.retainedData).toBe(true);
    const owner = await preparePackage((await buildTestPackage({ signWith: keys })).bytes, deps);
    expect(owner.ok && owner.prepared.retainedData).toBe(false);
  });
});

describe("preparePackage", () => {
  it("reads an unsigned package and lists what needs approval", async () => {
    const { deps } = setup();
    const r = await preparePackage(
      (await buildTestPackage({ permissions: ["notes.read", "items.write", "storage"] })).bytes,
      deps,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.prepared.signerKey).toBeNull();
    expect(r.prepared.signedByPostapad).toBe(false);
    expect(r.prepared.consent.permissions).toEqual(["notes.read", "items.write"]);
  });

  it("refuses a tampered file and a reserved id", async () => {
    const { deps } = setup();
    const tampered = await preparePackage(
      (await buildTestPackage({ tamperMain: "evil()" })).bytes,
      deps,
    );
    expect(tampered).toMatchObject({ ok: false, failure: { kind: "bundle" } });

    const reserved = await preparePackage((await buildTestPackage({ id: "kanban" })).bytes, deps);
    expect(reserved).toMatchObject({ ok: false, failure: { kind: "reserved-id" } });
  });

  it("an update from a different signer is refused; the same signer shows only the new permissions", async () => {
    const { registry, deps } = setup();
    const keys = await makeKeyPair();
    const v1 = await preparePackage((await buildTestPackage({ signWith: keys })).bytes, deps);
    if (!v1.ok) throw new Error("v1");
    await registry.install(v1.prepared.input);
    await registry.grants.grantAll(v1.prepared.manifest);

    const v2 = await preparePackage(
      (
        await buildTestPackage({
          signWith: keys,
          version: "1.1.0",
          permissions: ["notes.read", "items.write", "storage"],
        })
      ).bytes,
      deps,
    );
    expect(v2.ok).toBe(true);
    if (v2.ok) expect(v2.prepared.consent.permissions).toEqual(["items.write"]);

    const stranger = await preparePackage(
      (await buildTestPackage({ signWith: await makeKeyPair(), version: "1.2.0" })).bytes,
      deps,
    );
    expect(stranger).toMatchObject({ ok: false, failure: { kind: "different-signer" } });
    const unsigned = await preparePackage(
      (await buildTestPackage({ version: "1.2.0" })).bytes,
      deps,
    );
    expect(unsigned).toMatchObject({ ok: false, failure: { kind: "different-signer" } });
  });
});
