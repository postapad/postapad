import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without type declarations
import { listSpecs, parseTimes, partition } from "./e2e-shard.mjs";

const TIMES = fileURLToPath(new URL("../../apps/web/e2e/shard-times.json", import.meta.url));
const WEB_YML = fileURLToPath(new URL("../../.github/workflows/_web.yml", import.meta.url));

type Shards = string[][];

describe("e2e shards", () => {
  it("puts every spec file in exactly one shard", () => {
    const specs = listSpecs() as string[];
    expect(specs.length).toBeGreaterThan(10);
    expect(specs.every((f) => !f.startsWith("e2e/") && !f.includes("\\"))).toBe(true);
    const shards = partition(specs, {}, 6) as Shards;
    const all = shards.flat();
    expect(all.length).toBe(specs.length);
    expect(new Set(all)).toEqual(new Set(specs));
  });

  it("balances by time, not by file count", () => {
    const times = {
      "a.spec.ts": 100,
      "b.spec.ts": 60,
      "c.spec.ts": 40,
      "d.spec.ts": 5,
      "e.spec.ts": 5,
    };
    const shards = partition(Object.keys(times), times, 2) as Shards;
    const load = (s: string[]) => s.reduce((n, f) => n + times[f as keyof typeof times], 0);
    expect(shards.map(load).sort()).toEqual([105, 105]);
    expect(shards[0]).toEqual(["a.spec.ts", "d.spec.ts"]);
  });

  it("gives a spec missing from the table the median time", () => {
    const times = { "a.spec.ts": 10, "b.spec.ts": 20, "c.spec.ts": 30 };
    const shards = partition(
      ["a.spec.ts", "b.spec.ts", "c.spec.ts", "new.spec.ts"],
      times,
      2,
    ) as Shards;
    // new = 20 → c(30) | b(20), then new(20) to the lighter shard, then a(10).
    expect(shards).toEqual([
      ["a.spec.ts", "c.spec.ts"],
      ["b.spec.ts", "new.spec.ts"],
    ]);
  });

  it("is deterministic and rejects a bad shard count", () => {
    const specs = listSpecs() as string[];
    const times = JSON.parse(readFileSync(TIMES, "utf8")).webkit as Record<string, number>;
    expect(partition(specs, times, 6)).toEqual(partition([...specs].reverse(), times, 6));
    expect(() => partition(specs, times, 0)).toThrow();
  });

  it("reads per-file seconds from list reporter lines in a CI log", () => {
    const log = [
      "2026-12-07T16:52:08.2Z   ✓    4 [webkit] › e2e/dates.spec.ts:83:1 › Set due date… (8.1s)",
      "2026-12-07T16:52:09.2Z   ✓    3 [webkit] › e2e/dates.spec.ts:90:1 › other (900ms)",
      "  ✘    5 [chromium] › e2e/board.spec.ts:10:5 › group › title (1.2m)",
      "  -    6 [webkit] › e2e/perf.spec.ts:7:1 › skipped here",
      "Running 167 tests using 2 workers, shard 2 of 4",
    ].join("\n");
    const t = parseTimes(log) as Record<string, Record<string, number>>;
    expect(t.webkit!["dates.spec.ts"]).toBeCloseTo(9);
    expect(t.webkit!["perf.spec.ts"]).toBe(0);
    expect(t.chromium!["board.spec.ts"]).toBeCloseTo(72);
  });

  it("matches the shard matrix in the CI workflow", () => {
    const yml = readFileSync(WEB_YML, "utf8");
    for (const project of ["chromium", "webkit"]) {
      const rows = [
        ...yml.matchAll(new RegExp(`browser: ${project}, shard: (\\d+), of: (\\d+)`, "g")),
      ];
      expect(rows.length, project).toBeGreaterThan(0);
      const of = Number(rows[0]![2]);
      expect(
        rows.map((r) => Number(r[1])),
        project,
      ).toEqual(Array.from({ length: of }, (_, i) => i + 1));
      expect(
        rows.every((r) => Number(r[2]) === of),
        project,
      ).toBe(true);
    }
  });
});
