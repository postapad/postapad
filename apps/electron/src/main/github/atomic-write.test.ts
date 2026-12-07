import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readJsonFile, writeJsonDurable } from "./atomic-write";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "postapad-atomic-"));
  dirs.push(d);
  return d;
};

describe("writeJsonDurable", () => {
  it("creates the folder, replaces the file and leaves no temp file", async () => {
    const file = join(tmp(), "sub", "a.json");
    await writeJsonDurable(file, { n: 1 });
    await writeJsonDurable(file, { n: 2 });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ n: 2 });
    expect(readdirSync(join(file, ".."))).toEqual(["a.json"]);
  });

  it("a stale temp file from a crash never replaces the file; a corrupt file reads as null", async () => {
    const d = tmp();
    const file = join(d, "a.json");
    await writeJsonDurable(file, { n: 1 });
    writeFileSync(`${file}.tmp`, "{ partial");
    expect(await readJsonFile(file)).toEqual({ n: 1 });
    await writeJsonDurable(file, { n: 3 });
    expect(await readJsonFile(file)).toEqual({ n: 3 });
    writeFileSync(file, "");
    expect(await readJsonFile(file)).toBeNull();
    expect(await readJsonFile(join(d, "missing.json"))).toBeNull();
  });
});
