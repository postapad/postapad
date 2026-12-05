// Frontmatter work must not depend on the size of the body: only the lines up to the closing
// delimiter are read (FORMAT.md §3.1).

import { describe, expect, it } from "vitest";
import { parseNote, serializeNote, splitNoteSource } from "./parse";

const FRONTMATTER =
  "---\nid: 01J0000000000000000000000A\ntitle: Perf\ncreated: 2026-12-01T00:00:00Z\n" +
  "updated: 2026-12-01T00:00:00Z\ntopics: [a, b]\npostapad: 1\n---\n";

/** About 1 MB of short body lines, `---` among them (they are body text, not delimiters). */
function body(eol: string): string {
  const line = `A body line with some text, 한글 included, and a bit more.${eol}`;
  const parts: string[] = [];
  let size = 0;
  while (size < 1_000_000) {
    parts.push(line, `---${eol}`);
    size += line.length + 3 + eol.length;
  }
  return parts.join("");
}

/** Best of a few runs, so a garbage collection pause does not fail the test. */
function best(run: () => void): number {
  let min = Infinity;
  for (let i = 0; i < 7; i++) {
    const t0 = performance.now();
    run();
    min = Math.min(min, performance.now() - t0);
  }
  return min;
}

describe("frontmatter parse does not read the body", () => {
  for (const eol of ["\n", "\r\n", "\r"]) {
    const label = JSON.stringify(eol);
    const fm = FRONTMATTER.replace(/\n/g, eol);
    const text = fm + body(eol);

    it(`parses a 1 MB body in under 5 ms (${label})`, () => {
      parseNote(text);
      expect(best(() => parseNote(text))).toBeLessThan(5);
      expect(best(() => splitNoteSource(text))).toBeLessThan(5);
    });

    it(`splits and round-trips byte-exact (${label})`, () => {
      const parsed = parseNote(text);
      expect(parsed.metadata.state).toBe("valid");
      expect(parsed.source.frontmatter?.close).toBe("---" + eol);
      expect(parsed.source.body.length).toBe(text.length - fm.length);
      expect(serializeNote(parsed.source)).toBe(text);
    });
  }

  it("treats an unclosed frontmatter as body text, also for a large file", () => {
    const text = "---\ntitle: x\n" + body("\n").replace(/^---$/gm, "-- -");
    const src = splitNoteSource(text);
    expect(src.frontmatter).toBeNull();
    expect(serializeNote(src)).toBe(text);
  });
});
