import { spawnSync } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without type declarations
import { keyIdOf, loadPublicKeys, run, verifySignature } from "./sign-web.mjs";

const SCRIPT = fileURLToPath(new URL("./sign-web.mjs", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "sign-web-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const newKey = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    pem: privateKey.export({ format: "pem", type: "pkcs8" }) as string,
    spki: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    publicKey,
  };
};
const keyA = newKey();
const keyB = newKey();

let n = 0;
let site = "";
let keysFile = "";
let outDir = "";

/** A site with two files and a matching release.json (schema-independent apart from `files`). */
function makeSite(): void {
  const dir = join(root, `case-${n++}`);
  site = join(dir, "site");
  outDir = join(dir, "web-sig");
  keysFile = join(dir, "web-keys.json");
  mkdirSync(join(site, "assets"), { recursive: true });
  const files = { "index.html": "<html></html>", "assets/app.js": "console.log(1)\n" };
  const table: Record<string, { sha256: string; size: number }> = {};
  for (const [p, text] of Object.entries(files)) {
    writeFileSync(join(site, p), text);
    table[p] = { sha256: sha(text), size: Buffer.byteLength(text) };
  }
  writeFileSync(join(site, "release.json"), JSON.stringify({ files: table }, null, 2) + "\n");
  writeFileSync(keysFile, JSON.stringify([{ id: "x", spki: keyA.spki, role: "active" }]));
}

function sign(env: Record<string, string>) {
  const out: string[] = [];
  const err: string[] = [];
  const code = run(
    [site, "--keys", keysFile, "--out", outDir],
    env,
    (s: string) => out.push(s),
    (s: string) => err.push(s),
  );
  return { code, text: [...out, ...err].join("\n") };
}

beforeEach(makeSite);

describe("sign-web", () => {
  it("signs the exact release.json bytes in the documented format", () => {
    const r = sign({ WEB_SIGNING_KEY: keyA.pem });
    expect(r.code).toBe(0);
    const sigText = readFileSync(join(outDir, "release.json.sig"), "utf8");
    const parsed = JSON.parse(sigText);
    expect(Object.keys(parsed)).toEqual(["v", "alg", "keyId", "sig"]);
    expect(parsed.v).toBe(1);
    expect(parsed.alg).toBe("ed25519");
    expect(parsed.keyId).toMatch(/^[0-9a-f]{16}$/);
    expect(Buffer.from(parsed.sig, "base64")).toHaveLength(64);
    const raw = createPublicKey({
      key: Buffer.from(keyA.spki, "base64"),
      format: "der",
      type: "spki",
    })
      .export({ format: "der", type: "spki" })
      .subarray(-32);
    expect(parsed.keyId).toBe(sha(raw).slice(0, 16));
    expect(keyIdOf(keyA.publicKey)).toBe(parsed.keyId);
    const bytes = readFileSync(join(site, "release.json"));
    expect(verifySignature(bytes, sigText, loadPublicKeys(readFileSync(keysFile, "utf8")))).toBe(
      true,
    );
    // Any change to the signed bytes breaks it.
    const flipped = Buffer.from(bytes);
    flipped[0] = flipped[0]! ^ 1;
    expect(verifySignature(flipped, sigText, loadPublicKeys(readFileSync(keysFile, "utf8")))).toBe(
      false,
    );
  });

  it("accepts a second listed key (standby)", () => {
    writeFileSync(
      keysFile,
      JSON.stringify([
        { id: "a", spki: keyA.spki, role: "active" },
        { id: "b", spki: keyB.spki, role: "standby" },
      ]),
    );
    expect(sign({ WEB_SIGNING_KEY: keyB.pem }).code).toBe(0);
  });

  it("deploys unsigned with a notice when the key is absent or blank", () => {
    for (const env of [{}, { WEB_SIGNING_KEY: "" }, { WEB_SIGNING_KEY: "  \n" }]) {
      const r = sign(env);
      expect(r.code).toBe(0);
      expect(r.text).toMatch(/^::notice::/);
    }
    expect(() => readFileSync(join(outDir, "release.json.sig"))).toThrow();
  });

  it("checks the site against release.json even when unsigned", () => {
    writeFileSync(join(site, "extra.txt"), "x");
    const r = sign({});
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/not listed in release\.json: extra\.txt/);
    expect(r.text).not.toMatch(/::notice::/);
    rmSync(join(site, "extra.txt"));
    writeFileSync(join(site, "release.json"), "not json");
    expect(sign({}).code).toBe(1);
    rmSync(join(site, "release.json"));
    expect(sign({}).code).toBe(1);
  });

  it("fails when a key is set that is not listed in web-keys.json", () => {
    const r = sign({ WEB_SIGNING_KEY: keyB.pem });
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/does not verify/);
  });

  it("fails when web-keys.json is empty, missing or malformed", () => {
    for (const content of ["[]", "{", null]) {
      if (content === null) rmSync(keysFile);
      else writeFileSync(keysFile, content);
      expect(sign({ WEB_SIGNING_KEY: keyA.pem }).code).toBe(1);
    }
  });

  it("fails on a malformed or non-ed25519 key without echoing it", () => {
    const bad = sign({
      WEB_SIGNING_KEY: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----",
    });
    expect(bad.code).toBe(1);
    expect(bad.text).not.toContain("AAAA");
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ format: "pem", type: "pkcs8" })
      .toString();
    expect(sign({ WEB_SIGNING_KEY: rsa }).code).toBe(1);
  });

  it("fails when one byte of a listed file changed", () => {
    const p = join(site, "assets", "app.js");
    const bytes = readFileSync(p);
    bytes[0] = bytes[0]! ^ 1;
    writeFileSync(p, bytes);
    const r = sign({ WEB_SIGNING_KEY: keyA.pem });
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/hash differs: assets\/app\.js/);
  });

  it("fails on an extra, a missing or a resized file", () => {
    writeFileSync(join(site, "extra.txt"), "x");
    expect(sign({ WEB_SIGNING_KEY: keyA.pem }).text).toMatch(
      /not listed in release.json: extra.txt/,
    );
    rmSync(join(site, "extra.txt"));
    writeFileSync(join(site, "assets", "app.js"), "longer than before\n");
    expect(sign({ WEB_SIGNING_KEY: keyA.pem }).text).toMatch(/size differs/);
    rmSync(join(site, "assets", "app.js"));
    expect(sign({ WEB_SIGNING_KEY: keyA.pem }).text).toMatch(/listed but missing/);
  });

  it("ignores an existing release.json.sig in the site", () => {
    writeFileSync(join(site, "release.json.sig"), "old");
    expect(sign({ WEB_SIGNING_KEY: keyA.pem }).code).toBe(0);
  });

  it("fails when release.json has no files table", () => {
    writeFileSync(join(site, "release.json"), JSON.stringify({ schema: 1 }));
    expect(sign({ WEB_SIGNING_KEY: keyA.pem }).code).toBe(1);
  });

  it("never prints key material, as a process either", () => {
    const body = keyA.pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
    for (const key of [keyA.pem, keyB.pem, "garbage " + keyA.pem.slice(0, 40)]) {
      const r = spawnSync(process.execPath, [SCRIPT, site, "--keys", keysFile, "--out", outDir], {
        env: { ...process.env, WEB_SIGNING_KEY: key },
        encoding: "utf8",
      });
      const text = `${r.stdout}${r.stderr}`;
      expect(text).not.toContain("PRIVATE KEY");
      expect(text).not.toContain(body.slice(0, 20));
    }
  });
});
