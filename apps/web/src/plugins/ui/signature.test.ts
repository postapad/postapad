import { describe, expect, it } from "vitest";
import { readPackage } from "./package";
import { buildTestPackage, makeKeyPair } from "./package.test-util";
import { checkSignature, shortKeyId } from "./signature";

const enc = new TextEncoder();

describe("checkSignature", () => {
  it("treats a package without a signature as unsigned", async () => {
    expect(await checkSignature(enc.encode("{}"), null)).toEqual({
      ok: true,
      signerKey: null,
      signedByPostapad: false,
    });
  });

  it("accepts a valid signature; it is Postapad's only when the key id is trusted", async () => {
    const keys = await makeKeyPair();
    const p = await buildTestPackage({ signWith: keys });
    const pkg = await readPackage(p.bytes);
    const other = await checkSignature(pkg.manifest, pkg.signature, []);
    expect(other).toEqual({ ok: true, signerKey: p.keyId, signedByPostapad: false });
    const trusted = await checkSignature(pkg.manifest, pkg.signature, [p.keyId!]);
    expect(trusted).toEqual({ ok: true, signerKey: p.keyId, signedByPostapad: true });
  });

  it("identifies the signer by the full SHA-256 of the key, never by a prefix", async () => {
    const keys = await makeKeyPair();
    const p = await buildTestPackage({ signWith: keys });
    expect(p.keyId).toMatch(/^[0-9a-f]{64}$/);
    const pkg = await readPackage(p.bytes);
    const r = await checkSignature(pkg.manifest, pkg.signature, []);
    expect(r).toMatchObject({ ok: true, signerKey: p.keyId });
    // A trusted list holding only the 16-character prefix (what a grinder could match) trusts nothing.
    const prefixOnly = await checkSignature(pkg.manifest, pkg.signature, [shortKeyId(p.keyId!)]);
    expect(prefixOnly).toEqual({ ok: true, signerKey: p.keyId, signedByPostapad: false });
    // Same prefix, different tail: not the same key.
    const lookalike = p.keyId!.slice(0, 16) + "0".repeat(48);
    const other = await checkSignature(pkg.manifest, pkg.signature, [lookalike]);
    expect(other).toMatchObject({ signedByPostapad: false });
  });

  it("rejects a signature over different manifest bytes", async () => {
    const keys = await makeKeyPair();
    const pkg = await readPackage((await buildTestPackage({ signWith: keys })).bytes);
    const changed = await checkSignature(enc.encode('{"changed":true}'), pkg.signature, []);
    expect(changed).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("rejects a signature file that is not one", async () => {
    for (const text of ["nope", "{}", '{"v":1,"alg":"ed25519","key":"AAAA","sig":"AAAA"}']) {
      const r = await checkSignature(enc.encode("{}"), enc.encode(text), []);
      expect(r).toEqual({ ok: false, reason: "malformed" });
    }
  });
});
