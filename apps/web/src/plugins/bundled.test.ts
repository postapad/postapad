import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { fileHash } from "@postapad/plugin-api";
import { writeZip } from "@postapad/core";
import { compareVersions, parseBundledLock, seedBundledPlugins, type BundledLock } from "./bundled";
import { memoryPluginDb } from "./idb";
import { PluginRegistry } from "./registry";

const enc = new TextEncoder();
const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
function keyPair(seedText: string) {
  const priv = createPrivateKey({
    key: Buffer.concat([PKCS8, createHash("sha256").update(seedText).digest()]),
    format: "der",
    type: "pkcs8",
  });
  const raw = createPublicKey(priv).export({ type: "spki", format: "der" }).subarray(-32);
  return { priv, raw, id: createHash("sha256").update(raw).digest("hex") };
}
const postapad = keyPair("test key a");
const stranger = keyPair("test key b");

async function pack(id: string, version: string, key: ReturnType<typeof keyPair> | null) {
  const main = enc.encode(`export function activate() {} // ${id} ${version}`);
  const manifest = enc.encode(
    JSON.stringify({
      manifestVersion: 1,
      id,
      name: { en: id },
      description: { en: id },
      version,
      api: "1.0",
      publisher: "postapad",
      license: "MIT",
      main: "main.js",
      permissions: [],
      net: [],
      contributes: {},
      files: { "main.js": await fileHash(main) },
    }),
  );
  const entries = [
    { name: "manifest.json", data: manifest },
    { name: "main.js", data: main },
  ];
  if (key) {
    const sig = sign(null, manifest, key.priv).toString("base64");
    entries.push({
      name: "signature",
      data: enc.encode(
        JSON.stringify({ v: 1, alg: "ed25519", key: key.raw.toString("base64"), sig }),
      ),
    });
  }
  const bytes = writeZip(entries);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes, entry: { id, version, sha256, source: `${id}-${version}.postapad-plugin` } };
}

async function setup(pkgs: Awaited<ReturnType<typeof pack>>[]) {
  const db = memoryPluginDb();
  const registry = new PluginRegistry(db);
  const files = new Map(pkgs.map((p) => [p.entry.source, p.bytes]));
  const lock: BundledLock = { schema: 1, plugins: pkgs.map((p) => p.entry) };
  const seed = (l: BundledLock = lock) =>
    seedBundledPlugins({
      registry,
      db,
      lock: l,
      fetchPackage: async (s) => files.get(s) ?? null,
      trusted: [postapad.id],
    });
  return { db, registry, lock, files, seed };
}

describe("seedBundledPlugins", () => {
  it("installs signed bundled plugins on first run, off, marked as Postapad's", async () => {
    const s = await setup([
      await pack("cat", "0.1.0", postapad),
      await pack("kanban", "0.1.0", postapad),
    ]);
    expect([...(await s.seed())]).toEqual([
      ["cat", "installed"],
      ["kanban", "installed"],
    ]);
    const list = await s.registry.list();
    expect(list.map((p) => [p.id, p.enabled, p.signedByPostapad])).toEqual([
      ["cat", false, true],
      ["kanban", false, true],
    ]);
  });

  it("never turns a plugin back on, and never brings back one the user uninstalled", async () => {
    const s = await setup([
      await pack("cat", "0.1.0", postapad),
      await pack("kanban", "0.1.0", postapad),
    ]);
    await s.seed();
    expect(await s.registry.enable("cat")).toBe("ok");
    expect(await s.registry.disable("cat")).toBe(true);
    await s.registry.uninstall("kanban");
    expect([...(await s.seed())]).toEqual([
      ["cat", "kept"],
      ["kanban", "removed-by-user"],
    ]);
    const list = await s.registry.list();
    expect(list.map((p) => [p.id, p.enabled])).toEqual([["cat", false]]);
  });

  it("an enabled plugin stays enabled across an update to a newer bundled version", async () => {
    const v1 = await pack("cat", "0.1.0", postapad);
    const s = await setup([v1]);
    await s.seed();
    await s.registry.enable("cat");
    const v2 = await pack("cat", "0.2.0", postapad);
    s.files.set(v2.entry.source, v2.bytes);
    expect([...(await s.seed({ schema: 1, plugins: [v2.entry] }))]).toEqual([["cat", "updated"]]);
    const [cat] = await s.registry.list();
    expect([cat?.version, cat?.enabled]).toEqual(["0.2.0", true]);
  });

  it("an uninstalled plugin stays gone when a newer version ships", async () => {
    const s = await setup([await pack("cat", "0.1.0", postapad)]);
    await s.seed();
    await s.registry.uninstall("cat");
    const v2 = await pack("cat", "0.2.0", postapad);
    s.files.set(v2.entry.source, v2.bytes);
    expect([...(await s.seed({ schema: 1, plugins: [v2.entry] }))]).toEqual([
      ["cat", "removed-by-user"],
    ]);
    expect(await s.registry.list()).toEqual([]);
  });

  it("refuses a package whose hash differs from the lock, an unsigned one and one signed by another key", async () => {
    const good = await pack("cat", "0.1.0", postapad);
    const unsigned = await pack("kanban", "0.1.0", null);
    const other = await pack("gantt", "0.1.0", stranger);
    const s = await setup([good, unsigned, other]);
    s.files.set(good.entry.source, enc.encode("tampered"));
    expect([...(await s.seed())]).toEqual([
      ["cat", "failed"],
      ["kanban", "failed"],
      ["gantt", "failed"],
    ]);
    expect(await s.registry.list()).toEqual([]);
  });

  it("leaves a plugin that is already installed at the bundled version alone", async () => {
    const s = await setup([await pack("cat", "0.1.0", postapad)]);
    await s.seed();
    expect([...(await s.seed())]).toEqual([["cat", "kept"]]);
  });
});

describe("helpers", () => {
  it("compares versions numerically", () => {
    expect(compareVersions("0.9.0", "0.10.0")).toBeLessThan(0);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
  });
  it("parseBundledLock accepts the lock and rejects odd shapes", () => {
    const p = {
      id: "cat",
      version: "0.1.0",
      sha256: "a".repeat(64),
      source: "cat-0.1.0.postapad-plugin",
    };
    expect(parseBundledLock({ schema: 1, plugins: [p] })?.plugins).toHaveLength(1);
    expect(
      parseBundledLock({ schema: 1, plugins: [{ ...p, source: "../x.postapad-plugin" }] }),
    ).toBeNull();
    expect(parseBundledLock(null)).toBeNull();
  });
});
