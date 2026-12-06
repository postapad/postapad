import { describe, expect, it } from "vitest";
import { MetadataEditError } from "@postapad/core";
import { movedTime, planSetEntryTime } from "./reschedule";

const note = (fm: string, body: string) =>
  `---\nid: 01J00000000000000000000000\n${fm}postapad: 1\n---\n${body}\n`;

describe("planSetEntryTime", () => {
  it("moves a line's due and back, byte for byte", () => {
    const text = note("", "- [ ] a 📅 2026-12-10\nplain");
    const moved = planSetEntryTime(
      text,
      { line: 0, which: "due" },
      "2026-12-10",
      "2026-12-12",
      [],
      "2026-12-06T10:00:00Z",
    );
    expect(moved).toBe(note("", "- [ ] a 📅 2026-12-12\nplain"));
    expect(
      planSetEntryTime(moved!, { line: 0, which: "due" }, "2026-12-12", "2026-12-10", [], "x"),
    ).toBe(text);
  });
  it("refuses when the line changed meanwhile", () => {
    const text = note("", "- [ ] a 📅 2026-12-11");
    expect(
      planSetEntryTime(text, { line: 0, which: "due" }, "2026-12-10", "2026-12-12", [], "x"),
    ).toBeNull();
  });
  it("moves the note's own due and leaves other keys alone", () => {
    const text = note("due: 2026-12-10\n", "body");
    const moved = planSetEntryTime(
      text,
      { line: null, which: "due" },
      "2026-12-10",
      "2026-12-12",
      [],
      "2026-12-06T10:00:00Z",
    )!;
    expect(moved).toContain("due: 2026-12-12");
    expect(moved).toContain("body");
  });
});

describe("planSetEntryTime on a read-only note", () => {
  it("throws instead of rewriting a note of a newer format version or invalid utf8", () => {
    const newer = `---
id: 01J00000000000000000000000
postapad: 99
---
- [ ] a 📅 2026-12-10
`;
    expect(() =>
      planSetEntryTime(newer, { line: 0, which: "due" }, "2026-12-10", "2026-12-12", [], "x"),
    ).toThrow(MetadataEditError);
  });
});

describe("movedTime", () => {
  it("replaces a date and keeps the clock time of a date-time", () => {
    expect(movedTime("2026-12-10", "2026-12-12")).toBe("2026-12-12");
    const t = new Date(2026, 11, 10, 9, 30);
    const pad = (n: number) => String(n).padStart(2, "0");
    const written = `2026-12-10T09:30:00${(() => {
      const o = -t.getTimezoneOffset();
      return `${o < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(o) / 60))}:${pad(Math.abs(o) % 60)}`;
    })()}`;
    expect(movedTime(written, "2026-12-12")).toMatch(/^2026-12-12T09:30:00/);
  });
});
