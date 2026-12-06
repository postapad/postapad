import { describe, expect, it } from "vitest";
import {
  compareRelease,
  isReleaseId,
  isSafePath,
  parseManifest,
  servedPaths,
  uniqueBlobs,
  unservableExtension,
} from "./manifest";
import { makeManifest } from "./testing";

const bytes = (o: unknown): Buffer => Buffer.from(JSON.stringify(o));
const good = () => makeManifest().json;
const ruleOf = (o: unknown): string | null => {
  const r = parseManifest(bytes(o));
  return r.ok ? null : r.rule;
};

describe("parseManifest", () => {
  it("accepts a schema 2 manifest and derives the release id", () => {
    const m = good();
    const r = parseManifest(bytes(m));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.id).toBe(`1.1.0+${(m.commit as string).slice(0, 12)}`);
    expect(isReleaseId(r.id)).toBe(true);
    expect(r.manifest.files["index.html"]?.size).toBeGreaterThan(0);
  });

  it("rejects every broken rule (fail closed)", () => {
    const g = good();
    const files = g.files as Record<string, unknown>;
    const cases: [Record<string, unknown>, string][] = [
      [{ ...g, schema: 1 }, "schema"],
      [{ ...g, app: "other" }, "app"],
      [{ ...g, version: "1.1.0-beta.1" }, "version"],
      [{ ...g, version: "01.1.0" }, "version"],
      [{ ...g, commit: "ABC" }, "commit"],
      [{ ...g, built: "yesterday" }, "built"],
      [{ ...g, size: -1 }, "size"],
      [{ ...g, minShell: 0 }, "min-shell"],
      [{ ...g, minShell: 1.5 }, "min-shell"],
      [{ ...g, shellApi: 1001 }, "shell-api"],
      [{ ...g, cspSha256: "x" }, "csp-sha256"],
      [{ ...g, files: [] }, "files"],
      [{ ...g, files: {} }, "file-count"],
      [{ ...g, files: { ...files, "a/../b.js": { sha256: "0".repeat(64), size: 1 } } }, "path"],
      [{ ...g, files: { ...files, "a\\b.js": { sha256: "0".repeat(64), size: 1 } } }, "path"],
      [{ ...g, files: { ...files, "a%2e.js": { sha256: "0".repeat(64), size: 1 } } }, "path"],
      [{ ...g, files: { ...files, "c:x.js": { sha256: "0".repeat(64), size: 1 } } }, "path"],
      [{ ...g, files: { ...files, "a//b.js": { sha256: "0".repeat(64), size: 1 } } }, "path"],
      [{ ...g, files: { ...files, "release.json": { sha256: "0".repeat(64), size: 1 } } }, "path"],
      [{ ...g, files: { ...files, "x.js": { sha256: "0".repeat(63), size: 1 } } }, "file-sha256"],
      [{ ...g, files: { ...files, "x.js": { sha256: "A".repeat(64), size: 1 } } }, "file-sha256"],
      [
        { ...g, files: { ...files, "x.js": { sha256: "0".repeat(64), size: 33 * 2 ** 20 } } },
        "file-size",
      ],
      [{ ...g, files: { "app.js": { sha256: "0".repeat(64), size: 1 } } }, "no-index"],
      [{ ...g, notes: "x" }, "notes"],
      [{ ...g, notes: [{ version: "1", en: "a".repeat(20_001), ko: "" }] }, "notes"],
    ];
    for (const [m, rule] of cases) expect(ruleOf(m), rule).toBe(rule);
  });

  it("caps the total size, the file count and the byte length", () => {
    const g = good();
    const big: Record<string, unknown> = { "index.html": { sha256: "0".repeat(64), size: 1 } };
    for (let i = 0; i < 7; i++) big[`f${i}.js`] = { sha256: "0".repeat(64), size: 32 * 2 ** 20 };
    expect(ruleOf({ ...g, files: big })).toBe("total-size");
    const many: Record<string, unknown> = {};
    for (let i = 0; i < 5001; i++) many[`f${i}.js`] = { sha256: "0".repeat(64), size: 1 };
    expect(ruleOf({ ...g, files: many })).toBe("file-count");
    expect(parseManifest(Buffer.alloc(2 * 2 ** 20 + 1, 32))).toEqual({
      ok: false,
      rule: "too-large",
    });
    expect(parseManifest(Buffer.from([0xff, 0xfe]))).toEqual({ ok: false, rule: "json" });
  });

  it("keeps a __proto__ path as a plain entry", () => {
    const g = good();
    const raw = JSON.stringify(g).replace(
      '"files":{',
      '"files":{"__proto__":{"sha256":"' + "0".repeat(64) + '","size":1},',
    );
    const r = parseManifest(Buffer.from(raw));
    expect(r.ok).toBe(true);
    if (r.ok) expect(Object.keys(r.manifest.files)).toContain("__proto__");
  });

  it("lists served paths without sw.js and CNAME and finds unknown extensions", () => {
    const { json } = makeManifest({
      files: { "index.html": "i", "sw.js": "s", CNAME: "c", "a.js": "i" },
    });
    const r = parseManifest(bytes(json));
    if (!r.ok) throw new Error(r.rule);
    expect(servedPaths(r.manifest)).toEqual(["a.js", "index.html"]);
    expect(uniqueBlobs(r.manifest).size).toBe(1);
    expect(unservableExtension(r.manifest)).toBeNull();
    const odd = parseManifest(
      bytes(makeManifest({ files: { "index.html": "i", "x.exe": "e" } }).json),
    );
    if (!odd.ok) throw new Error(odd.rule);
    expect(unservableExtension(odd.manifest)).toBe("x.exe");
  });

  it("orders releases by semver", () => {
    expect(compareRelease({ version: "1.10.0" }, { version: "1.9.0" })).toBeGreaterThan(0);
    expect(compareRelease({ version: "1.0.0" }, { version: "1.0.0" })).toBe(0);
    expect(compareRelease({ version: "x" }, { version: "0.0.1" })).toBeLessThan(0);
  });

  it("checks path segments like the router", () => {
    expect(isSafePath("assets/a.js")).toBe(true);
    for (const p of ["", "/a.js", "a/", ".", "a/./b", "a\u0001b", "a:b"])
      expect(isSafePath(p)).toBe(false);
  });
});
