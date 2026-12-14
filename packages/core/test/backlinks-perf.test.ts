// Backlink index at 10k notes, checked for results only. Wall-clock budgets were dropped:
// a slow or loaded machine must not change what the index answers. Speed is measured
// by the benchmark scripts, not asserted here.
import { describe, expect, it } from "vitest";
import { createBacklinkIndex, findLinks, splitNoteSource, type LinkSource } from "../src/index";
import { generateNotes } from "../../../fixtures/perf/generate";

const COUNT = 10_000;
const LOOKUPS = 200;

function sources(): LinkSource[] {
  const notes = generateNotes(COUNT);
  const ids = notes.map((n) => /^---\nid: ([0-9A-Z]{26})\n/.exec(n.text)![1]!);
  const titles = notes.map((n) => /^# (.*)$/m.exec(splitNoteSource(n.text).body)![1]!);
  // Each note links to three others: by id, by title, and to a title nobody has.
  return notes.map((n, i) => {
    const body = `${splitNoteSource(n.text).body}[[${ids[(i * 7 + 1) % COUNT]}|x]] [[${titles[(i * 13 + 5) % COUNT]}]] [[nowhere ${i}]]\n`;
    return {
      key: ids[i]!,
      id: ids[i]! as LinkSource["id"],
      title: titles[i]!,
      trashed: false,
      links: findLinks(body).notes,
    };
  });
}

describe("backlink index at 10k notes", () => {
  const all = sources();

  it("indexes every note and finds the backlinks of a sampled note", () => {
    const ix = createBacklinkIndex(all);
    expect(ix.size).toBe(COUNT);
    for (let r = 0; r < LOOKUPS; r++) {
      const j = (r * 37) % COUNT;
      // Note i links by id to (i * 7 + 1) % COUNT, so note j is linked from i = (j - 1) * 7^-1 mod COUNT.
      const sourcesOfJ = all
        .filter((s, i) => (i * 7 + 1) % COUNT === j)
        .map((s) => s.key)
        .sort();
      const found = ix
        .backlinks(all[j]!.key)
        .filter((b) => !b.embed)
        .map((b) => b.source)
        .sort();
      expect(found).toEqual(expect.arrayContaining(sourcesOfJ));
    }
  });

  it("keeps the index consistent after updating and removing one note", () => {
    const ix = createBacklinkIndex(all);
    for (let r = 0; r < LOOKUPS; r++) {
      const s = all[(r * 37) % COUNT]!;
      const before = ix.backlinks(s.key);
      ix.update({ ...s });
      expect(ix.backlinks(s.key)).toEqual(before);
      expect(ix.size).toBe(COUNT);
    }
    const gone = all[0]!;
    ix.remove(gone.key);
    expect(ix.size).toBe(COUNT - 1);
    expect(ix.brokenFrom(gone.key)).toEqual([]);
  });

  it("reports the broken link of a sampled note (a title nobody has)", () => {
    const ix = createBacklinkIndex(all);
    for (let r = 0; r < LOOKUPS; r++) {
      const i = (r * 37) % COUNT;
      const found = ix.brokenFrom(all[i]!.key);
      // The link to a title nobody has resolves to no note.
      expect(found.some((p) => p.keys.length === 0)).toBe(true);
    }
  });
});
