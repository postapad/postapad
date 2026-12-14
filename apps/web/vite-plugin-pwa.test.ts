import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { shellCspDigestInput } from "./csp";
import { parseReleaseInfo } from "./src/update/notes";
import { parsePackageList } from "./src/update/packages";
import { MIN_SHELL } from "../../packages/core/src/platform/desktop-api.ts";
import { pwaPlugin } from "./vite-plugin-pwa";

const here = dirname(fileURLToPath(import.meta.url));
const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");

type Manifest = {
  schema: number;
  app: string;
  version: string;
  commit: string;
  built: string;
  size: number;
  minShell: number;
  shellApi: number;
  cspSha256: string;
  files: Record<string, { sha256: string; size: number }>;
  notes: unknown[];
  packages: unknown;
};

/** Runs the plugin's generateBundle on a small fake bundle and returns what it emitted. */
function emit(): Map<string, string | Uint8Array> {
  const out = new Map<string, string | Uint8Array>();
  const plugin = pwaPlugin("/");
  const hook = plugin.generateBundle as {
    handler: (this: unknown, o: unknown, b: unknown) => void;
  };
  const ctx = {
    emitFile: (f: { fileName: string; source: string | Uint8Array }) =>
      out.set(f.fileName, f.source),
  };
  hook.handler.call(
    ctx,
    {},
    {
      "index.html": { type: "asset", source: "<html>é</html>" },
      "assets/app-abc.js": { type: "chunk", code: 'console.log("héllo")' },
      "assets/font.woff2": { type: "asset", source: new Uint8Array([0, 1, 2, 255]) },
    },
  );
  return out;
}

describe("release.json schema 2", () => {
  const out = emit();
  const rel = JSON.parse(out.get("release.json") as string) as Manifest;

  it("carries the schema 2 fields and keeps the old ones", () => {
    expect(rel.schema).toBe(2);
    expect(rel.app).toBe("postapad");
    expect(rel.minShell).toBe(MIN_SHELL);
    expect(MIN_SHELL).toBeGreaterThanOrEqual(4);
    expect(Number.isInteger(rel.shellApi)).toBe(true);
    expect(rel.cspSha256).toBe(sha(shellCspDigestInput()));
    expect(rel.size).toBeGreaterThan(0);
    expect(Array.isArray(rel.notes)).toBe(true);
  });

  it("is still read by the existing release reader", () => {
    const info = parseReleaseInfo(rel);
    expect(info?.version).toBe(rel.version);
    expect(info?.size).toBe(rel.size);
    expect(info?.notes.length).toBe(rel.notes.length);
  });

  it("lists every emitted file except release.json with the hash and size of its final bytes", () => {
    const names = [...out.keys()].filter((n) => n !== "release.json");
    for (const n of [
      "index.html",
      "assets/app-abc.js",
      "assets/font.woff2",
      "sw.js",
      "manifest.webmanifest",
    ])
      expect(Object.keys(rel.files)).toContain(n);
    expect(Object.keys(rel.files)).not.toContain("release.json");
    for (const n of names) {
      const body = out.get(n)!;
      const bytes = typeof body === "string" ? Buffer.from(body, "utf8") : body;
      expect(rel.files[n], n).toEqual({ sha256: sha(bytes), size: bytes.byteLength });
    }
    expect(rel.files["assets/font.woff2"]?.size).toBe(4);
    expect(rel.files["index.html"]?.size).toBe(Buffer.byteLength("<html>é</html>"));
  });

  it("includes the public files (CNAME too) and sorts the paths", () => {
    expect(rel.files["theme-boot.js"]).toBeDefined();
    expect(rel.files["icons/icon.svg"]).toBeDefined();
    const keys = Object.keys(rel.files);
    expect(keys).toEqual([...keys].sort());
  });

  it("lists the shipped npm packages, which the page reader validates", () => {
    const list = parsePackageList(rel.packages);
    expect(list).not.toBeNull();
    expect(list!.length).toBeGreaterThan(10);
    expect(list).toEqual([...new Set(list)].sort());
    expect(list!.some((e) => e.startsWith("@postapad/"))).toBe(false);
    expect(parseReleaseInfo(rel)?.packages).toEqual(list);
  });

  it("is identical when emitted twice", () => {
    expect(emit().get("release.json")).toBe(out.get("release.json"));
    expect(emit().get("sw.js")).toBe(out.get("sw.js"));
  });

  it("does not put the version or commit into the service worker beyond the cache name", () => {
    const sw = out.get("sw.js") as string;
    expect(sw).toMatch(/postapad-[0-9a-f]{16}/);
    expect(sw).not.toContain(rel.commit.length > 7 ? rel.commit : "\0");
  });
});

// Runs against apps/web/dist after `npm run build -w @postapad/web`; skipped when there is no build.
describe("built dist", () => {
  const dist = join(here, "dist");
  const built = existsSync(join(dist, "release.json"));
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap((n) => {
      const p = join(d, n);
      return statSync(p).isDirectory() ? walk(p) : [p];
    });
  it.skipIf(!built)(
    "every listed hash and size matches the file on disk, and nothing is unlisted",
    () => {
      const rel = JSON.parse(readFileSync(join(dist, "release.json"), "utf8")) as Manifest;
      const onDisk = walk(dist)
        .map((p) => relative(dist, p).split("\\").join("/"))
        .filter((n) => n !== "release.json")
        .sort();
      expect(Object.keys(rel.files)).toEqual(onDisk);
      for (const n of onDisk) {
        const b = readFileSync(join(dist, n));
        expect(rel.files[n], n).toEqual({ sha256: sha(b), size: b.byteLength });
      }
    },
  );
});
