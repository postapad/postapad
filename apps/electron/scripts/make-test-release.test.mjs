import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeTestRelease } from "./make-test-release.mjs";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "..", "test", "fixtures");
const keyA = join(fixtures, "web-test-a.pem");
const keyB = join(fixtures, "web-test-b.pem");
const pubA = createPublicKey(readFileSync(join(fixtures, "web-test-a.pub")));
const pubB = createPublicKey(readFileSync(join(fixtures, "web-test-b.pub")));

let root;
let src;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "postapad-make-test-release-"));
  src = join(root, "dist-web");
  mkdirSync(join(src, "assets"), { recursive: true });
  writeFileSync(
    join(src, "index.html"),
    '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src \'self\'">' +
      '<meta name="postapad-version" content="0.94.0"><script type="module" src="./assets/app.js"></script>' +
      "</head><body></body></html>\n",
  );
  writeFileSync(join(src, "assets", "app.js"), 'console.log("app");\n');
  writeFileSync(join(src, "assets", "app.css"), "body{margin:0}\n");
  writeFileSync(join(src, "files.json"), "[]");
  writeFileSync(
    join(src, "release.json"),
    JSON.stringify({
      version: "0.94.0",
      commit: "a".repeat(40),
      built: "2026-12-01T00:00:00Z",
      size: 1,
      notes: [],
    }) + "\n",
  );
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function build(name, extra = {}) {
  return makeTestRelease({
    out: join(root, name),
    key: keyA,
    src,
    version: "999.0.0",
    minShell: 4,
    tamper: null,
    brokenBoot: false,
    ...extra,
  });
}

function readSig(outDir) {
  const bytes = readFileSync(join(outDir, "release.json"));
  const sig = JSON.parse(readFileSync(join(outDir, "release.json.sig"), "utf8"));
  return { bytes, sig };
}

function hashMismatches(outDir, release) {
  return Object.entries(release.files).filter(([p, meta]) => {
    const bytes = readFileSync(join(outDir, p));
    return bytes.byteLength !== meta.size || sha(bytes) !== meta.sha256;
  });
}

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

describe("make-test-release", () => {
  it("writes a schema 2 release that verifies with test key a", () => {
    const { outDir, release } = build("ok");
    const { bytes, sig } = readSig(outDir);
    expect(release.schema).toBe(2);
    expect(release.app).toBe("postapad");
    expect(release.version).toBe("999.0.0");
    expect(release.minShell).toBe(4);
    expect(release.files["test-extra.txt"]).toBeDefined();
    expect(release.files["release.json"]).toBeUndefined();
    expect(existsSync(join(outDir, "release.json"))).toBe(true);
    expect(readFileSync(join(outDir, "index.html"), "utf8")).toContain(
      '<meta name="postapad-version" content="999.0.0"',
    );
    expect(sig).toMatchObject({ v: 1, alg: "ed25519" });
    expect(verify(null, bytes, pubA, Buffer.from(sig.sig, "base64"))).toBe(true);
    expect(hashMismatches(outDir, release)).toEqual([]);
  });

  it("fails verification with test key b", () => {
    const { outDir } = build("wrong-key", { key: keyB });
    const { bytes, sig } = readSig(outDir);
    expect(verify(null, bytes, pubB, Buffer.from(sig.sig, "base64"))).toBe(true);
    expect(verify(null, bytes, pubA, Buffer.from(sig.sig, "base64"))).toBe(false);
  });

  it("--tamper changes one byte after hashing: signature holds, hash does not", () => {
    const { outDir, release } = build("tampered", { tamper: "assets/app.js" });
    const { bytes, sig } = readSig(outDir);
    expect(verify(null, bytes, pubA, Buffer.from(sig.sig, "base64"))).toBe(true);
    expect(hashMismatches(outDir, release).map(([p]) => p)).toEqual(["assets/app.js"]);
  });

  it("--broken-boot replaces the page with a throwing script", () => {
    const { outDir, release } = build("broken", { brokenBoot: true });
    const html = readFileSync(join(outDir, "index.html"), "utf8");
    expect(html).toContain('src="broken-boot.js"');
    expect(html).not.toContain("assets/app.js");
    expect(release.files["broken-boot.js"]).toBeDefined();
    expect(hashMismatches(outDir, release)).toEqual([]);
  });

  it("rejects a non-semver version and an out-of-range --min-shell", () => {
    expect(() => build("bad-version", { version: "1.0.0-beta" })).toThrow(/semver/);
    expect(() => build("bad-shell", { minShell: 0 })).toThrow(/min-shell/);
  });
});
