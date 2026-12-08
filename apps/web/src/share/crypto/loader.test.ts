// The lazy loader: one load shared by every caller, a failed load retried by the next call, and an app-facing view
// of the build without its test-only entry points. The lazy chunk is replaced by the build initialised from its file.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as glue from "@postapad/crypto-wasm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const initGlue = vi.fn<() => Promise<typeof glue>>();
vi.mock("./wasm-entry", () => ({ initGlue }));

const wasmPath = createRequire(import.meta.url).resolve(
  "@postapad/crypto-wasm/postapad_crypto_bg.wasm",
);
const ready = async (): Promise<typeof glue> => {
  glue.initSync({ module: readFileSync(wasmPath) });
  return glue;
};

beforeEach(() => {
  vi.resetModules();
  initGlue.mockReset();
});

describe("device crypto loader", () => {
  it("loads once for every caller", async () => {
    initGlue.mockImplementation(ready);
    const { loadDeviceCrypto } = await import("./loader");
    const [a, b] = await Promise.all([loadDeviceCrypto(), loadDeviceCrypto()]);
    expect(a).toBe(b);
    expect(await loadDeviceCrypto()).toBe(a);
    expect(initGlue).toHaveBeenCalledTimes(1);
  });

  it("lets the next call try again after a failed load", async () => {
    initGlue.mockRejectedValueOnce(new Error("offline")).mockImplementation(ready);
    const { loadDeviceCrypto } = await import("./loader");
    await expect(loadDeviceCrypto()).rejects.toThrow("offline");
    const c = await loadDeviceCrypto();
    expect(c.generatePrivateKey()).toHaveLength(32);
    expect(initGlue).toHaveBeenCalledTimes(2);
  });

  it("offers no test-only entry point and works end to end", async () => {
    const { deviceCryptoFrom } = await import("./loader");
    const c = deviceCryptoFrom(await ready());
    expect(Object.keys(c).filter((k) => /ForTests/i.test(k))).toEqual([]);

    const password = c.codePassword("7", "123456");
    const pa = c.startPake(password);
    const pb = c.startPake(password);
    // A message can be read only until `finish`, so take both first.
    const [ma, mb] = [pa.message, pb.message];
    const ka = pa.finish(mb);
    const kb = pb.finish(ma);
    expect(Buffer.from(ka).equals(Buffer.from(kb))).toBe(true);

    const a = c.generatePrivateKey();
    const b = c.generatePrivateKey();
    const psk = c.pakePsk(ka);
    const ha = c.pairingHandshake(true, a, psk);
    const hb = c.pairingHandshake(false, b, psk);
    hb.readMessage(ha.writeMessage());
    ha.readMessage(hb.writeMessage());
    hb.readMessage(ha.writeMessage());
    const sa = ha.intoSecure();
    const sb = hb.intoSecure();
    expect(Buffer.from(sb.remoteStatic).equals(Buffer.from(c.publicKey(a)))).toBe(true);
    const frame = sa.seal(new TextEncoder().encode("hello"));
    expect(frame.length).toBe(5 + c.frameOverhead());
    expect(new TextDecoder().decode(sb.open(frame))).toBe("hello");
    expect(() => sb.open(frame)).toThrow("replay");
  });

  it("surfaces the build's error codes", async () => {
    const { deviceCryptoFrom } = await import("./loader");
    const c = deviceCryptoFrom(await ready());
    expect(() => c.publicKey(new Uint8Array(31))).toThrow("bad-input");
    expect(() => c.pairKey(new Uint8Array(32).fill(1), new Uint8Array(32))).toThrow("weak-key");
  });
});
