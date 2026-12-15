import { describe, expect, it } from "vitest";
import { memoryPluginDb } from "./idb";
import { PluginRegistry, unavailableHere } from "./registry";
import { buildPackage } from "./helpers.test-util";

const setup = () => {
  const db = memoryPluginDb();
  return { db, registry: new PluginRegistry(db, undefined, () => 1000) };
};

describe("PluginRegistry install", () => {
  it("stores a valid package disabled and reports what needs consent", async () => {
    const { registry } = setup();
    const r = await registry.install(
      await buildPackage({ permissions: ["notes.read", "items.write", "storage"] }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plugin.enabled).toBe(false);
    expect(r.replaced).toBeNull();
    // storage is implicit; the other two must be approved
    expect(r.consent.permissions).toEqual(["notes.read", "items.write"]);
    expect((await registry.list()).map((p) => p.id)).toEqual(["test-plugin"]);
  });

  it("refuses an invalid manifest and a file that does not match its hash", async () => {
    const { registry, db } = setup();
    const bad = await buildPackage();
    const refused = await registry.install({ ...bad, manifest: new TextEncoder().encode("{}") });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.refusal.kind).toBe("manifest");

    const tampered = await buildPackage();
    (tampered.files as Map<string, Uint8Array>).set("main.js", new TextEncoder().encode("evil()"));
    const r = await registry.install(tampered);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.refusal.kind).toBe("bundle");
    expect(await db.plugins.keys()).toEqual([]);
    expect(await db.code.keys()).toEqual([]);
  });

  it("reserved ids need the Postapad signature; an update needs the same signer", async () => {
    const { registry } = setup();
    const reserved = await registry.install(await buildPackage({ id: "kanban" }));
    expect(reserved.ok).toBe(false);
    if (!reserved.ok) expect(reserved.refusal.kind).toBe("reserved-id");
    const ok = await registry.install(
      await buildPackage({ id: "kanban", signerKey: "pk1", signedByPostapad: true }),
    );
    expect(ok.ok).toBe(true);
    const other = await registry.install(
      await buildPackage({
        id: "kanban",
        version: "1.1.0",
        signerKey: "pk2",
        signedByPostapad: true,
      }),
    );
    expect(other.ok).toBe(false);
    if (!other.ok) expect(other.refusal.kind).toBe("different-signer");
  });
});

describe("PluginRegistry enable, update, uninstall", () => {
  it("enables only after the user approved what it asks for", async () => {
    const { registry } = setup();
    const r = await registry.install(await buildPackage({ permissions: ["notes.read"] }));
    if (!r.ok) throw new Error("install");
    expect(await registry.enable("test-plugin")).toBe("needs-consent");
    await registry.grants.grantAll(r.plugin.manifest);
    expect(await registry.enable("test-plugin")).toBe("ok");
    expect((await registry.get("test-plugin"))?.enabled).toBe(true);
    await registry.disable("test-plugin");
    expect((await registry.get("test-plugin"))?.enabled).toBe(false);
    expect(await registry.enable("nope")).toBe("not-found");
  });

  it("does not enable a plugin that needs a server the user chooses in a browser tab", async () => {
    const { registry } = setup();
    const r = await registry.install(
      await buildPackage({
        api: "1.1",
        permissions: ["net"],
        netUser: [{ id: "host", label: "Inbox host" }],
      }),
    );
    if (!r.ok) throw new Error("install");
    await registry.grants.grantAll(r.plugin.manifest);
    expect(await registry.enable("test-plugin", undefined, false)).toBe("unavailable");
    expect((await registry.get("test-plugin"))?.enabled).toBe(false);
    expect(await registry.enable("test-plugin", undefined, true)).toBe("ok");
  });

  it("treats the telegram inbox manifest (net, one user slot, no fixed origins) as desktop-only", async () => {
    const { registry } = setup();
    const r = await registry.install(
      await buildPackage({
        id: "telegram-inbox",
        api: "1.1",
        permissions: ["net", "notes.read", "notes.create", "notes.append", "storage"],
        netUser: [{ id: "host", label: "Inbox host" }],
      }),
    );
    if (!r.ok) throw new Error("install");
    expect(unavailableHere(r.plugin.manifest, false)).toBe(true);
    expect(unavailableHere(r.plugin.manifest, true)).toBe(false);
  });

  it("does not enable a plugin built for another API major", async () => {
    const { registry } = setup();
    const r = await registry.install(await buildPackage({ api: "2.0", permissions: [] }));
    expect(r.ok).toBe(true);
    expect(await registry.enable("test-plugin")).toBe("incompatible");
  });

  it("keeps a plugin on across an update, unless its permissions grew", async () => {
    const { registry } = setup();
    const first = await registry.install(await buildPackage({ permissions: ["notes.read"] }));
    if (!first.ok) throw new Error("install");
    await registry.grants.grantAll(first.plugin.manifest);
    await registry.enable("test-plugin");

    const same = await registry.install(
      await buildPackage({ version: "1.1.0", permissions: ["notes.read"] }),
    );
    expect(same.ok && same.plugin.enabled).toBe(true);
    expect(same.ok && same.replaced?.version).toBe("1.0.0");

    const grew = await registry.install(
      await buildPackage({ version: "1.2.0", permissions: ["notes.read", "items.write"] }),
    );
    expect(grew.ok && grew.plugin.enabled).toBe(false);
    expect(grew.ok && grew.consent.permissions).toEqual(["items.write"]);
  });

  it("uninstall removes code and grant but not the plugin's data", async () => {
    const { registry, db } = setup();
    const r = await registry.install(await buildPackage({ permissions: ["storage"] }));
    if (!r.ok) throw new Error("install");
    await registry.grants.grantAll(r.plugin.manifest);
    await db.data.put("test-plugin\u0000k", { a: 1 });
    expect(await registry.uninstall("test-plugin")).toBe(true);
    expect(await registry.get("test-plugin")).toBeUndefined();
    expect(await db.code.get("test-plugin")).toBeUndefined();
    expect(await registry.grants.get("test-plugin")).toBeUndefined();
    expect(await db.data.get("test-plugin\u0000k")).toEqual({ a: 1 });
  });
});

describe("PluginRegistry downgrade and retained data", () => {
  it("refuses a version older than the installed one unless the user confirmed", async () => {
    const { registry } = setup();
    await registry.install(await buildPackage({ version: "2.0.0" }));
    const old = await buildPackage({ version: "1.0.0" });
    const refused = await registry.install(old);
    expect(refused).toMatchObject({
      ok: false,
      refusal: { kind: "downgrade", installed: "2.0.0" },
    });
    expect((await registry.get("test-plugin"))?.version).toBe("2.0.0");
    const allowed = await registry.install({ ...old, allowDowngrade: true });
    expect(allowed.ok).toBe(true);
    expect((await registry.get("test-plugin"))?.version).toBe("1.0.0");
    // The same version again is not a downgrade.
    expect((await registry.install(old)).ok).toBe(true);
  });

  it("does not give a plugin of another publisher the data an uninstalled plugin left under the same id", async () => {
    const { registry, db } = setup();
    await registry.install(await buildPackage({ signerKey: "key-a" }));
    await db.data.put("test-plugin\u0000secret", { text: "old notes" });
    await registry.uninstall("test-plugin");
    expect(await db.data.get("test-plugin\u0000secret")).toEqual({ text: "old notes" });

    const stranger = await buildPackage({ signerKey: "key-b" });
    expect(await registry.retainedDataConflict("test-plugin", "key-b")).toBe(true);
    const refused = await registry.install(stranger);
    expect(refused).toMatchObject({ ok: false, refusal: { kind: "retained-data" } });
    expect(await registry.get("test-plugin")).toBeUndefined();
    // Nothing was deleted by the refusal.
    expect(await db.data.get("test-plugin\u0000secret")).toEqual({ text: "old notes" });

    // Only the user's explicit choice deletes the old data, and only then does the new plugin install.
    const ok = await registry.install({ ...stranger, discardRetainedData: true });
    expect(ok.ok).toBe(true);
    expect(await db.data.get("test-plugin\u0000secret")).toBeUndefined();
  });

  it("gives the data back to the same publisher, and ignores an owner mark with no data left", async () => {
    const { registry, db } = setup();
    await registry.install(await buildPackage({ signerKey: "key-a" }));
    await db.data.put("test-plugin\u0000k", 1);
    await registry.uninstall("test-plugin");
    expect(await registry.retainedDataConflict("test-plugin", "key-a")).toBe(false);
    expect((await registry.install(await buildPackage({ signerKey: "key-a" }))).ok).toBe(true);
    expect(await db.data.get("test-plugin\u0000k")).toBe(1);

    await registry.uninstall("test-plugin");
    await db.data.deletePrefix("test-plugin\u0000"); // "Remove plugin data"
    expect(await registry.retainedDataConflict("test-plugin", "key-b")).toBe(false);
    expect((await registry.install(await buildPackage({ signerKey: "key-b" }))).ok).toBe(true);
  });
});

describe("PluginRegistry readBundle", () => {
  it("returns the verified main file and refuses a bundle that changed in storage", async () => {
    const { registry, db } = setup();
    await registry.install(await buildPackage());
    const ok = await registry.readBundle("test-plugin");
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(new TextDecoder().decode(ok.main)).toContain("activate");

    const code = await db.code.get("test-plugin");
    code!.files["main.js"] = new TextEncoder().encode("tampered");
    await db.code.put("test-plugin", code!);
    const bad = await registry.readBundle("test-plugin");
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).toBe("integrity");

    await db.code.delete("test-plugin");
    const gone = await registry.readBundle("test-plugin");
    expect(!gone.ok && gone.reason).toBe("missing-code");
  });
});

describe("grants", () => {
  it("revoking a permission takes effect, and revoking net clears the origins", async () => {
    const { registry } = setup();
    const r = await registry.install(
      await buildPackage({ permissions: ["notes.read", "net"], net: ["https://a.example"] }),
    );
    if (!r.ok) throw new Error("install");
    await registry.grants.grantAll(r.plugin.manifest);
    const after = await registry.grants.revoke("test-plugin", { permission: "net" });
    expect(after?.permissions).toEqual(["notes.read"]);
    expect(after?.net).toEqual([]);
    expect(await registry.enable("test-plugin")).toBe("needs-consent");
  });
});
