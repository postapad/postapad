import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without type declarations
import { checkReleaseNotes } from "./check-release-notes.mjs";

const repoRoot = resolve(__dirname, "..");
const tempDirs: string[] = [];

function makeRepo(
  opts: { webVersion?: string; notes?: unknown; lockVersion?: string; crate?: boolean } = {},
): string {
  const dir = mkdtempSync(join(tmpdir(), "release-notes-"));
  tempDirs.push(dir);
  const version = opts.webVersion ?? "0.2.0";
  writeFileSync(join(dir, "package.json"), JSON.stringify({ workspaces: ["apps/*"] }));
  mkdirSync(join(dir, "apps/web"), { recursive: true });
  writeFileSync(join(dir, "apps/web/package.json"), JSON.stringify({ name: "web", version }));
  writeFileSync(
    join(dir, "package-lock.json"),
    JSON.stringify({ packages: { "apps/web": { version: opts.lockVersion ?? version } } }),
  );
  const notes = opts.notes ?? [
    { version: "0.2.0", date: "2026-12-05", en: "New thing.", ko: "새 기능." },
    { version: "0.1.0", date: "2026-12-01", en: "Start.", ko: "시작." },
  ];
  writeFileSync(
    join(dir, "apps/web/release-notes.json"),
    typeof notes === "string" ? notes : JSON.stringify(notes),
  );
  if (opts.crate) {
    writeFileSync(
      join(dir, "Cargo.toml"),
      '[workspace]\nmembers = ["crates/*"]\n\n[workspace.package]\nversion = "0.1.0"\n',
    );
    mkdirSync(join(dir, "crates/foo"), { recursive: true });
    writeFileSync(
      join(dir, "crates/foo/Cargo.toml"),
      '[package]\nname = "foo"\nversion.workspace = true\n',
    );
    writeFileSync(join(dir, "crates/foo/release-notes.json"), JSON.stringify(notes));
  }
  return dir;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("release-notes check", () => {
  it("passes for the real workspace", () => {
    expect(checkReleaseNotes(repoRoot)).toEqual([]);
  });

  it("passes for a consistent temporary repo", () => {
    expect(checkReleaseNotes(makeRepo())).toEqual([]);
  });

  it("fails when the newest note does not match package.json", () => {
    const problems = checkReleaseNotes(makeRepo({ webVersion: "0.3.0" }));
    expect(problems.join("\n")).toMatch(
      /newest release-notes entry is 0.2.0, package.json has 0.3.0/,
    );
  });

  it("fails when the lockfile disagrees with package.json", () => {
    const problems = checkReleaseNotes(makeRepo({ lockVersion: "0.1.0" }));
    expect(problems.join("\n")).toMatch(/package-lock.json has 0.1.0/);
  });

  it("fails when the ko text is missing", () => {
    const notes = [{ version: "0.2.0", date: "2026-12-05", en: "New thing.", ko: "  " }];
    const problems = checkReleaseNotes(makeRepo({ notes }));
    expect(problems.join("\n")).toMatch(/"ko" text is missing or empty/);
  });

  it("fails when entries are not newest first", () => {
    const notes = [
      { version: "0.1.0", date: "2026-12-01", en: "a", ko: "a" },
      { version: "0.2.0", date: "2026-12-05", en: "b", ko: "b" },
    ];
    const problems = checkReleaseNotes(makeRepo({ webVersion: "0.1.0", notes }));
    expect(problems.join("\n")).toMatch(/strictly descending/);
  });

  it("fails when the notes file is missing", () => {
    const dir = makeRepo();
    rmSync(join(dir, "apps/web/release-notes.json"));
    expect(checkReleaseNotes(dir).join("\n")).toMatch(/missing release-notes.json/);
  });

  it("covers Rust workspace crates (inherited version)", () => {
    const dir = makeRepo({ crate: true });
    // crate version is 0.1.0 but newest note is 0.2.0
    expect(checkReleaseNotes(dir).join("\n")).toMatch(
      /crates\/foo: newest release-notes entry is 0.2.0, Cargo.toml has 0.1.0/,
    );
    rmSync(join(dir, "crates/foo/release-notes.json"));
    expect(checkReleaseNotes(dir).join("\n")).toMatch(/crates\/foo: missing release-notes.json/);
  });
});
