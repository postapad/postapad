import { describe, expect, it } from "vitest";
import { buildResult, keptBothText, localAsOriginal, sameOriginalTitle, segments } from "./model";

const note = (id: string, title: string, body: string) =>
  `---\nid: ${id}\ncreated: 2026-01-01T00:00:00+00:00\nupdated: 2026-01-01T00:00:00+00:00\ntitle: "${title}"\n---\n${body}`;
const A = "01JH0000000000000000000001";
const B = "01JH0000000000000000000002";

describe("conflict model", () => {
  it("puts the local text back under the original id and title", () => {
    const r = note(A, "Plan", "x\n");
    const l = note(B, "Conflict: Plan", "y\n");
    const out = localAsOriginal(l, r);
    expect(out).toContain(`id: ${A}`);
    expect(out).toContain("title: Plan");
    expect(out).toContain("y\n");
  });
  it("builds results per hunk", () => {
    const s = segments("a\nb\nc\n", "a\nB\nc\n");
    expect(s.map((x) => x.kind)).toEqual(["same", "hunk", "same"]);
    expect(buildResult(s, new Map([[1, "remote"]]))).toBe("a\nb\nc\n");
    expect(buildResult(s, new Map([[1, "local"]]))).toBe("a\nB\nc\n");
    expect(buildResult(s, new Map())).toBe("a\nb\nB\nc\n");
  });
  it("separates both sides when the remote last line has no break", () => {
    const s = segments("a\nb", "a\nB");
    expect(buildResult(s, new Map([[1, "both"]]))).toBe("a\nb\nB");
  });
  it("matches a truncated original title and drops the mark on keep both", () => {
    const long = "x".repeat(100);
    expect(sameOriginalTitle(`Conflict: ${"x".repeat(80)}`, long)).toBe(true);
    expect(sameOriginalTitle("Conflict: Plan", "Other")).toBe(false);
    expect(keptBothText(note(B, "Conflict: Plan", "y\n"))).toContain("title: Plan (local copy)");
  });
});
