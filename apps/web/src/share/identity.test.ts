// This device's sharing identity against the real device crypto build (initialised from its file) and a memory
// backend for the sealed secret store (the IndexedDB backend is covered by e2e/share-identity.spec.ts).
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as glue from "@postapad/crypto-wasm";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createWrappedSecretStore, type SecretBackend } from "../ai/secret-store";
import { deviceCryptoFrom, type DeviceCrypto } from "./crypto/loader";
import {
  DEVICE_ID_PATTERN,
  IDENTITY_SECRET_NAME,
  IdentityUnreadableError,
  base32,
  createIdentityStore,
} from "./identity";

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

let dc: DeviceCrypto;
beforeAll(() => {
  const wasmPath = createRequire(import.meta.url).resolve(
    "@postapad/crypto-wasm/postapad_crypto_bg.wasm",
  );
  glue.initSync({ module: readFileSync(wasmPath) });
  dc = deviceCryptoFrom(glue);
});

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");

function setup(backend = new MemBackend()) {
  const crypto = vi.fn(() => Promise.resolve(dc));
  const store = createIdentityStore({
    secrets: createWrappedSecretStore(backend),
    crypto,
    now: () => 1_700_000_000_000,
  });
  return { backend, crypto, store };
}

/** Every byte the backend holds, as latin1 text and hex (to search for key material in any encoding). */
function dump(b: MemBackend): string {
  const parts: string[] = [];
  for (const [k, v] of b.m) {
    parts.push(k);
    if (v && typeof v === "object" && "data" in v) {
      const data = new Uint8Array((v as { data: ArrayBuffer }).data);
      parts.push(Buffer.from(data).toString("latin1"), hex(data));
    } else parts.push(JSON.stringify(v));
  }
  return parts.join("\n");
}

describe("base32", () => {
  it("matches the RFC 4648 vectors in lower case", () => {
    const enc = (s: string) => base32(new TextEncoder().encode(s));
    expect(["", "f", "fo", "foo", "foob", "fooba", "foobar"].map(enc)).toEqual([
      "",
      "my",
      "mzxq",
      "mzxw6",
      "mzxw6yq",
      "mzxw6ytb",
      "mzxw6ytboi",
    ]);
  });
});

describe("device identity", () => {
  it("has none until asked, and reading that needs no crypto build", async () => {
    const { store, crypto } = setup();
    expect(await store.load()).toBeNull();
    expect(await store.loadKeys()).toBeNull();
    expect(crypto).not.toHaveBeenCalled();
  });

  it("creates one identity with two different key pairs and keeps it", async () => {
    const { backend, store } = setup();
    const k = await store.ensure();
    expect(k.deviceId).toMatch(DEVICE_ID_PATTERN);
    expect(k.createdAt).toBe(1_700_000_000_000);
    for (const key of [k.noisePrivate, k.noisePublic, k.agePrivate, k.agePublic])
      expect(key).toHaveLength(32);
    expect(hex(dc.publicKey(k.noisePrivate))).toBe(hex(k.noisePublic));
    expect(hex(dc.publicKey(k.agePrivate))).toBe(hex(k.agePublic));
    expect(hex(k.noisePrivate)).not.toBe(hex(k.agePrivate));

    const again = await setup(backend).store.ensure();
    expect(again.deviceId).toBe(k.deviceId);
    expect(hex(again.noisePrivate)).toBe(hex(k.noisePrivate));
    const pub = await setup(backend).store.load();
    expect(pub).toEqual({
      deviceId: k.deviceId,
      noisePublic: k.noisePublic,
      agePublic: k.agePublic,
      createdAt: k.createdAt,
    });
  });

  it("never stores a key in plain form", async () => {
    const { backend, store } = setup();
    const k = await store.ensure();
    const all = dump(backend);
    for (const key of [k.noisePrivate, k.agePrivate, k.noisePublic]) {
      expect(all).not.toContain(hex(key));
      expect(all).not.toContain(Buffer.from(key).toString("latin1"));
    }
    expect(all).not.toContain(k.deviceId);
    expect([...backend.m.keys()].sort()).toEqual(["secret:" + IDENTITY_SECRET_NAME, "wrap-key"]);
  });

  it("keeps the private keys out of JSON, Object.keys, spreads and structured clones", async () => {
    const k = await setup().store.ensure();
    const json = JSON.stringify(k);
    expect(json).not.toContain(hex(k.noisePrivate));
    expect(json).not.toContain(hex(k.agePrivate));
    expect(json).toContain(hex(k.noisePublic));
    expect(Object.keys(k)).not.toContain("noisePrivate");
    expect(Object.keys({ ...k })).not.toContain("agePrivate");
    expect(Object.keys(structuredClone(k) as object)).not.toContain("noisePrivate");
    expect(Object.isFrozen(k)).toBe(true);
  });

  it("ends with one identity when two pages create one at the same time", async () => {
    const backend = new MemBackend();
    const [a, b] = await Promise.all([
      setup(backend).store.ensure(),
      setup(backend).store.ensure(),
    ]);
    expect(a.deviceId).toBe(b.deviceId);
    expect(hex(a.noisePrivate)).toBe(hex(b.noisePrivate));
  });

  it("reports an identity it cannot open and does not replace it until reset", async () => {
    const { backend, store } = setup();
    const first = await store.ensure();
    backend.m.set(
      "wrap-key",
      await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
        "encrypt",
        "decrypt",
      ]),
    );
    const fresh = setup(backend).store;
    await expect(fresh.load()).rejects.toBeInstanceOf(IdentityUnreadableError);
    await expect(fresh.ensure()).rejects.toBeInstanceOf(IdentityUnreadableError);
    expect(backend.m.has("secret:" + IDENTITY_SECRET_NAME)).toBe(true);

    await fresh.reset();
    expect(await fresh.load()).toBeNull();
    const second = await fresh.ensure();
    expect(second.deviceId).not.toBe(first.deviceId);
  });

  it("treats a damaged or foreign record as unreadable", async () => {
    const backend = new MemBackend();
    const secrets = createWrappedSecretStore(backend);
    const store = setup(backend).store;
    for (const bad of [
      "not json",
      "{}",
      JSON.stringify({ v: 2 }),
      JSON.stringify({ v: 1, deviceId: "x" }),
    ]) {
      await secrets.set(IDENTITY_SECRET_NAME, bad);
      await expect(store.load()).rejects.toBeInstanceOf(IdentityUnreadableError);
    }
    backend.m.set("secret:" + IDENTITY_SECRET_NAME, { plain: "text" });
    await expect(store.loadKeys()).rejects.toBeInstanceOf(IdentityUnreadableError);
  });

  it("gives keys two devices can pair with, and fingerprints in six groups of five digits", async () => {
    const a = await setup().store.ensure();
    const b = await setup().store.ensure();
    expect(hex(dc.pairKey(a.noisePrivate, b.noisePublic))).toBe(
      hex(dc.pairKey(b.noisePrivate, a.noisePublic)),
    );
    const { store } = setup();
    const fp = await store.fingerprint(a.noisePublic);
    expect(fp).toMatch(/^\d{5}( \d{5}){5}$/);
    expect(fp).toBe(dc.fingerprint(a.noisePublic));
  });
});
