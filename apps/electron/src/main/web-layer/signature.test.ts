import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseKeyList, productionKeys, testKeys, trustedKeys, webKeyFromText } from "./keys";
import { verifySignature } from "./signature";
import { makeKey, makeRelease, signBytes } from "./testing";

const a = makeKey("active");
const b = makeKey("standby");
const stranger = makeKey();
const rel = makeRelease(a);

describe("verifySignature", () => {
  it("accepts a release signed by an embedded key", () => {
    expect(verifySignature(rel.manifestBytes, rel.sigBytes, [a.web, b.web])).toEqual({
      ok: true,
      keyId: a.web.id,
    });
  });

  it("accepts the standby key alone (rotation)", () => {
    const sig = signBytes(rel.manifestBytes, b);
    expect(verifySignature(rel.manifestBytes, sig, [a.web, b.web])).toEqual({
      ok: true,
      keyId: b.web.id,
    });
  });

  it("refuses a stranger key even when it names an embedded keyId", () => {
    const sig = JSON.parse(signBytes(rel.manifestBytes, stranger).toString()) as Record<
      string,
      unknown
    >;
    sig.keyId = a.web.id;
    expect(
      verifySignature(rel.manifestBytes, Buffer.from(JSON.stringify(sig)), [a.web, b.web]),
    ).toEqual({
      ok: false,
      rule: "no-key-matches",
    });
  });

  it("refuses one extra byte in the manifest", () => {
    const tampered = Buffer.concat([rel.manifestBytes, Buffer.from(" ")]);
    expect(verifySignature(tampered, rel.sigBytes, [a.web]).ok).toBe(false);
  });

  it("refuses everything without keys", () => {
    expect(verifySignature(rel.manifestBytes, rel.sigBytes, [])).toEqual({
      ok: false,
      rule: "no-keys",
    });
  });

  it("names the broken rule of a malformed signature file", () => {
    const sig = JSON.parse(rel.sigBytes.toString()) as Record<string, unknown>;
    const as = (o: unknown) =>
      verifySignature(rel.manifestBytes, Buffer.from(JSON.stringify(o)), [a.web]);
    expect(verifySignature(rel.manifestBytes, Buffer.from("nope"), [a.web])).toEqual({
      ok: false,
      rule: "sig-json",
    });
    expect(as({ ...sig, v: 2 })).toEqual({ ok: false, rule: "sig-json" });
    expect(as({ ...sig, alg: "rsa" })).toEqual({ ok: false, rule: "sig-alg" });
    expect(as({ ...sig, sig: Buffer.alloc(63).toString("base64") })).toEqual({
      ok: false,
      rule: "sig-length",
    });
    expect(verifySignature(rel.manifestBytes, Buffer.alloc(5000, 32), [a.web])).toEqual({
      ok: false,
      rule: "sig-json",
    });
  });
});

describe("keys", () => {
  it("validates key lists (max 2, id matches the key, ed25519 only)", () => {
    expect(parseKeyList([a.web, b.web])).toEqual([a.web, b.web]);
    expect(parseKeyList([a.web, b.web, stranger.web])).toBeNull();
    expect(parseKeyList([{ ...a.web, id: b.web.id }])).toBeNull();
    expect(parseKeyList([{ ...a.web, role: "main" }])).toBeNull();
    expect(parseKeyList([a.web, a.web])).toBeNull();
    expect(parseKeyList({})).toBeNull();
  });

  it("ships a valid production list without any test key", () => {
    const raw: unknown = JSON.parse(
      readFileSync(join(__dirname, "../../../web-keys.json"), "utf8"),
    );
    const list = parseKeyList(raw);
    expect(list).not.toBeNull();
    expect(productionKeys()).toEqual(list);
    const fixtures = testKeys(join(__dirname, "../../../test/fixtures"));
    for (const k of fixtures) expect(productionKeys().map((p) => p.spki)).not.toContain(k.spki);
  });

  it("uses test keys only unpackaged with POSTAPAD_WEB_TEST_KEYS=1", () => {
    const pem = (k: typeof a) =>
      `-----BEGIN PUBLIC KEY-----\n${k.web.spki}\n-----END PUBLIC KEY-----\n`;
    const files: Record<string, string> = {
      "web-test-a.pub": pem(a),
      "web-test-b.pub": b.web.spki,
    };
    const read = (p: string): string => {
      const name = p.split(/[\\/]/).pop() ?? "";
      const text = files[name];
      if (text === undefined) throw new Error("ENOENT");
      return text;
    };
    const on = { POSTAPAD_WEB_TEST_KEYS: "1" };
    expect(trustedKeys({ packaged: false, env: on, testKeyDir: "x", read })).toEqual([
      a.web,
      b.web,
    ]);
    expect(trustedKeys({ packaged: true, env: on, testKeyDir: "x", read })).toEqual(
      productionKeys(),
    );
    expect(trustedKeys({ packaged: false, env: {}, testKeyDir: "x", read })).toEqual(
      productionKeys(),
    );
    expect(webKeyFromText("garbage", "active")).toBeNull();
  });
});
