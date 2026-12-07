import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { jsonSlices, readJsonFile, writeJsonDurable } from "./atomic-write";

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

describe("jsonSlices", () => {
  it("joins to exactly what JSON.stringify gives, for small and sliced shapes", () => {
    const big = Array.from({ length: 1234 }, (_, i) => ({
      path: `n${i}.md`,
      title: i % 3 ? null : "한글",
    }));
    const blobs = Object.fromEntries(
      Array.from({ length: 1100 }, (_, i) => [`k${i}`, "a".repeat(40)]),
    );
    const values: unknown[] = [
      {},
      { n: 1 },
      { a: undefined, b: [1, undefined, () => 1], c: "x", d: () => 1 },
      { version: 1, commit: "c", entries: big },
      { version: 1, state: { v: 1 }, blobs },
      { entries: Array.from({ length: 501 }, (_, i) => i), tail: [] },
      { entries: new Array(1200), tail: 1 },
      { entries: Object.assign(new Array(600), { 7: { a: 1 } }) },
      [1, 2],
      "text",
      null,
    ];
    for (const v of values) expect([...jsonSlices(v)].join("")).toBe(JSON.stringify(v));
  });

  it("writes a big file that reads back whole", async () => {
    const file = join(tmp(), "big.json");
    const entries = Array.from({ length: 20_000 }, (_, i) => ({ path: `note-${i}.md`, size: i }));
    await writeJsonDurable(file, { version: 1, entries });
    expect(await readJsonFile(file)).toEqual({ version: 1, entries });
  });
});
