import { describe, expect, it } from "vitest";
import { parseNote } from "@postapad/core";
import { generateNotes } from "../../../fixtures/perf/generate";

describe("perf fixture generator", () => {
  it("is deterministic and seed-dependent", () => {
    expect(generateNotes(50, 1)).toEqual(generateNotes(50, 1));
    expect(generateNotes(50, 2)).not.toEqual(generateNotes(50, 1));
  });
  it("makes unique ids, valid notes and a unique search token per note", () => {
    const notes = generateNotes(300);
    const ids = new Set<string>();
    for (const [i, n] of notes.entries()) {
      const m = /^---\nid: ([0-9A-Z]{26})\n/.exec(n.text);
      expect(m, n.name).not.toBeNull();
      ids.add(m![1]!);
      expect(n.text).toContain(`zq${i}q\n`);
      expect(parseNote(n.text).source.frontmatter).not.toBeNull();
    }
    expect(ids.size).toBe(300);
  });
});
