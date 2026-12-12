import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The app policy admits `blob:` as a script and worker source, because every plugin frame is a srcdoc document that
// inherits the app's policy and imports its bundle from a blob: URL made inside the frame (csp.ts). That makes any
// blob: URL the app itself creates a possible script source, so the files that make object URLs are listed here, and
// none of them may feed one to a script, worker or module import. Add a file only after checking it the same way.
const SRC = fileURLToPath(new URL("../src/", import.meta.url));

const MAKES_OBJECT_URLS = [
  "attachments/preview.ts",
  "io/download.ts",
  "viewer/Viewer.tsx",
  "viewer/save.ts",
];

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* sources(p);
    else if (/\.tsx?$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name)) yield p;
  }
}

const rel = (p: string): string => relative(SRC, p).replaceAll("\\", "/");

describe("blob: object URLs and the script sources they could reach", () => {
  const files = [...sources(SRC)].map((p) => ({ path: rel(p), text: readFileSync(p, "utf8") }));

  it("are made only by the files that were checked", () => {
    const makers = files.filter((f) => f.text.includes("createObjectURL")).map((f) => f.path);
    expect(makers.sort()).toEqual([...MAKES_OBJECT_URLS].sort());
  });

  it("never go to a worker, importScripts, a module import or a script element in those files", () => {
    for (const f of files.filter((x) => MAKES_OBJECT_URLS.includes(x.path))) {
      expect(f.text, f.path).not.toMatch(/new\s+(Shared)?Worker\s*\(/);
      expect(f.text, f.path).not.toMatch(/importScripts\s*\(/);
      expect(f.text, f.path).not.toMatch(/\bimport\s*\(\s*[^"'`\s)]/);
      expect(f.text, f.path).not.toMatch(/createElement\(\s*["']script["']/);
      expect(f.text, f.path).not.toMatch(/text\/javascript|application\/javascript/);
    }
  });
});
