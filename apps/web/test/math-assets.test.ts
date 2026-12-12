// The bundled math stylesheet and fonts must be the installed KaTeX package's own (only the font list is trimmed).
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const here = join(__dirname, "..", "src", "math");
const pkgDir = dirname(createRequire(join(here, "x.js")).resolve("katex/package.json"));
const strip = (css: string): string =>
  css.replace(/^\/\*[\s\S]*?\*\/\r?\n/, "").replace(/\r\n/g, "\n");
const woff2Only = (css: string): string =>
  css.replace(/(src: url\(fonts\/[A-Za-z0-9_-]+\.woff2\) format\("woff2"\)), url\([^;]*;/g, "$1;");

describe("bundled KaTeX assets", () => {
  it("the stylesheet is KaTeX's own with woff2 only", () => {
    const theirs = woff2Only(strip(readFileSync(join(pkgDir, "dist", "katex.css"), "utf8")));
    const ours = strip(readFileSync(join(here, "katex.css"), "utf8"));
    expect(ours).toBe(theirs);
    expect(ours).not.toMatch(/\.(woff|ttf)\b/);
  });
  it("the fonts are byte-identical to the package's woff2 files", () => {
    const names = readdirSync(join(pkgDir, "dist", "fonts")).filter((n) => n.endsWith(".woff2"));
    expect(names.length).toBe(20);
    expect(readdirSync(join(here, "fonts")).sort()).toEqual(names.sort());
    for (const n of names)
      expect(
        readFileSync(join(here, "fonts", n)).equals(readFileSync(join(pkgDir, "dist", "fonts", n))),
      ).toBe(true);
  });
  it("every font face the print path preloads is declared", () => {
    const css = readFileSync(join(here, "katex.css"), "utf8");
    const families = new Set(
      [...css.matchAll(/font-family: "(KaTeX_[A-Za-z0-9]+)"/g)].map((m) => m[1]),
    );
    const code = readFileSync(join(here, "typeset.ts"), "utf8");
    for (const f of families) expect(code).toContain(f);
  });
});
