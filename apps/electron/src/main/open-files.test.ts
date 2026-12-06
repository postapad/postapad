import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  candidatePaths,
  MAX_FILES_PER_LAUNCH,
  openedFiles,
  type OpenFilesDeps,
} from "./open-files";

let base = "";
let vault = "";
let outside = "";
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "postapad-open-"));
  vault = join(base, "vault");
  outside = join(base, "outside");
  mkdirSync(join(vault, "sub"), { recursive: true });
  mkdirSync(outside);
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

const deps = (resolved: Record<string, string>): OpenFilesDeps => ({
  platform: process.platform,
  currentRoot: () => vault,
  resolveInCurrent: (rel) => Promise.resolve(resolved[rel] ?? null),
});

describe("open files", () => {
  it("skips the executable and switches and caps the count", () => {
    const argv = ["app.exe", "--flag", "a.md", ...Array.from({ length: 40 }, (_, i) => `f${i}.md`)];
    const got = candidatePaths(argv);
    expect(got[0]).toBe("a.md");
    expect(got).toHaveLength(MAX_FILES_PER_LAUNCH);
  });

  it("maps a note inside the vault to its id and a foreign file to its text", async () => {
    writeFileSync(join(vault, "sub", "n.md"), "x");
    writeFileSync(join(vault, "plain.md"), "한글\n");
    const got = await openedFiles(
      ["app", join(vault, "sub", "n.md"), join(vault, "plain.md")],
      deps({ "sub/n.md": "01ID" }),
    );
    expect(got).toEqual([
      { kind: "note", noteId: "01ID" },
      { kind: "external", name: "plain.md", text: "한글\n" },
    ]);
  });

  it("offers a file outside the vault as external, by base name only", async () => {
    writeFileSync(join(outside, "A.MD"), "# hi");
    const got = await openedFiles(["app", join(outside, "A.MD")], deps({}));
    expect(got).toEqual([{ kind: "external", name: "A.MD", text: "# hi" }]);
    expect(JSON.stringify(got)).not.toContain(base);
  });

  it("refuses relative paths, other extensions, missing files and invalid UTF-8", async () => {
    writeFileSync(join(outside, "bad.md"), Buffer.from([0xff, 0xfe, 0x00, 0xc3]));
    writeFileSync(join(outside, "x.txt"), "x");
    const got = await openedFiles(
      ["app", "rel.md", join(outside, "x.txt"), join(outside, "none.md"), join(outside, "bad.md")],
      deps({}),
    );
    expect(got).toEqual([
      { kind: "unreadable", name: "none.md", reason: "io" },
      { kind: "unreadable", name: "bad.md", reason: "not-utf8" },
    ]);
  });

  it("ignores a link", async () => {
    writeFileSync(join(outside, "real.md"), "x");
    try {
      symlinkSync(join(outside, "real.md"), join(outside, "link.md"));
    } catch {
      return; // no permission to create links on this machine
    }
    expect(await openedFiles(["app", join(outside, "link.md")], deps({}))).toEqual([]);
  });
});
