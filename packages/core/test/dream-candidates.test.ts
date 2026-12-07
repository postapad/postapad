// Deterministic Dream candidates against the made-up vault in fixtures/ai/dream/ (candidates.json lists what must
// and must not be found).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findDreamCandidates, type DreamCandidate, type DreamCandidateNote } from "../src/index";

const base = fileURLToPath(new URL("../../../fixtures/ai/dream/", import.meta.url));
const load = (rel: string): unknown => JSON.parse(readFileSync(join(base, rel), "utf8"));
interface Want {
  duplicate: { mustFind: string[][]; mustNotFind: string[][] };
  related: { mustFind: string[][]; mustNotFind: string[][] };
  unfinished: { mustFind: string[]; mustNotFind: string[] };
  orphan: { mustFind: string[]; mustNotFind: string[] };
  neverSent: string[];
}

const vault = load("vault.json") as {
  now: string;
  labels: string[];
  exclude: string[];
  notes: DreamCandidateNote[];
};
const want = load("candidates.json") as Want;
const run = (): DreamCandidate[] =>
  findDreamCandidates(vault.notes, {
    now: vault.now,
    exclude: vault.exclude,
    labels: vault.labels,
  });

const pairs = (kind: string): Set<string> =>
  new Set(
    run()
      .filter((c) => c.kind === kind)
      .map((c) => c.notes.slice(0, 2).sort().join("|")),
  );
const key = (p: string[]): string => [...p].sort().join("|");

describe("findDreamCandidates", () => {
  for (const kind of ["duplicate", "related"] as const) {
    it(`${kind}: finds what it must, nothing it must not`, () => {
      const found = pairs(kind);
      for (const p of want[kind].mustFind)
        expect(found.has(key(p)), `${kind} ${p.join(",")}`).toBe(true);
      for (const p of want[kind].mustNotFind)
        expect(found.has(key(p)), `${kind} ${p.join(",")}`).toBe(false);
    });
  }
  for (const kind of ["unfinished", "orphan"] as const) {
    it(`${kind}: finds what it must, nothing it must not`, () => {
      const found = new Set(
        run()
          .filter((c) => c.kind === kind)
          .map((c) => c.notes[0]),
      );
      for (const id of want[kind].mustFind) expect(found.has(id), `${kind} ${id}`).toBe(true);
      for (const id of want[kind].mustNotFind) expect(found.has(id), `${kind} ${id}`).toBe(false);
    });
  }
  it("never lists a trashed or excluded note", () => {
    for (const c of run()) for (const id of c.notes) expect(want.neverSent).not.toContain(id);
  });
  it("is deterministic, sorted, with ids and strengths in range", () => {
    const a = run();
    expect(run()).toEqual(a);
    const order = ["duplicate", "related", "unfinished", "orphan"];
    for (let i = 1; i < a.length; i++) {
      const [p, q] = [a[i - 1]!, a[i]!];
      expect(order.indexOf(p.kind) <= order.indexOf(q.kind)).toBe(true);
    }
    for (const c of a) {
      expect(c.strength).toBeGreaterThanOrEqual(0);
      expect(c.strength).toBeLessThanOrEqual(1);
      expect(c.id.startsWith(`${c.kind}:`)).toBe(true);
    }
  });
  it("lists the open items of an unfinished note as exact lines", () => {
    const c = run().find(
      (x) => x.kind === "unfinished" && x.notes[0] === want.unfinished.mustFind[1],
    )!;
    const body = vault.notes.find((n) => n.id === c.notes[0])!.body;
    expect(c.items!.length).toBeGreaterThan(0);
    for (const it of c.items!) expect(body).toContain(it.text);
    expect(c.items![0]!.why).toBe("past-due");
  });
  it("does not use the clock", () => {
    const later = findDreamCandidates(vault.notes, {
      now: "2030-01-01T00:00:00Z",
      exclude: vault.exclude,
      labels: vault.labels,
    });
    expect(
      later.some((c) => c.kind === "unfinished" && c.notes[0] === want.unfinished.mustNotFind[0]),
    ).toBe(true);
  });
});
