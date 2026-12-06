import { describe, expect, it } from "vitest";
import { scanNote, type ScannedNote } from "../aggregate";
import { addMonths, buildAgenda, buildEntries, monthGrid, shiftMonth, weekOf } from "./model";

const ctx = { now: Date.parse("2026-12-10T12:00:00Z"), zone: "UTC" };
const scanned = (id: string, text: string, archived = false): ScannedNote => ({
  id,
  title: id,
  untitled: false,
  archived,
  scan: scanNote(id, text, []),
});
const note = (fm: string, body: string) =>
  `---\nid: 01J00000000000000000000000\n${fm}postapad: 1\n---\n${body}\n`;

describe("buildEntries", () => {
  const notes = [
    scanned(
      "a",
      note(
        "due: 2026-12-12\n",
        "- [ ] open late 📅 2026-12-01\n- [x] done 📅 2026-12-02 ✅ 2026-12-02\nevent 🛫 2026-12-11 📅 2026-12-13\n",
      ),
    ),
    scanned("b", note("due: 2026-11-01\n", "text"), true),
  ];
  it("lists dues and starts, flags only open items and live notes as overdue", () => {
    const all = buildEntries(notes, ctx, { showDone: true });
    expect(all.map((e) => `${e.noteId}:${e.line ?? "n"}:${e.which}:${e.overdue}`)).toEqual([
      "b:n:due:false",
      "a:0:due:true",
      "a:1:due:false",
      "a:2:start:false",
      "a:n:due:false",
      "a:2:due:false",
    ]);
  });
  it("leaves done items out when asked", () => {
    const some = buildEntries(notes, ctx, { showDone: false });
    expect(some.some((e) => e.status === "done")).toBe(false);
  });
  it("groups the agenda", () => {
    const a = buildAgenda(buildEntries(notes, ctx, { showDone: false }), ctx);
    expect(a.overdue.map((e) => e.line)).toEqual([0]);
    expect(a.today).toEqual([]);
    expect(a.upcoming.map((u) => u.day)).toEqual(["2026-12-11", "2026-12-12", "2026-12-13"]);
  });
});

describe("month grid", () => {
  it("fills whole weeks from the week start", () => {
    const g = monthGrid("2026-12-10", 0);
    expect(g[0]![0]).toBe("2026-11-29");
    expect(g.flat()).toContain("2026-12-31");
    expect(g.every((w) => w.length === 7)).toBe(true);
    expect(monthGrid("2026-12-10", 1)[0]![0]).toBe("2026-11-30");
  });
  it("shifts months across years", () => {
    expect(shiftMonth("2026-12-10", 1)).toBe("2027-01-01");
    expect(shiftMonth("2026-01-31", -1)).toBe("2025-12-01");
  });
});

describe("weekOf and addMonths", () => {
  it("gives the seven days from the first day of the week", () => {
    expect(weekOf("2026-12-10", 1)).toEqual([
      "2026-12-07",
      "2026-12-08",
      "2026-12-09",
      "2026-12-10",
      "2026-12-11",
      "2026-12-12",
      "2026-12-13",
    ]);
    expect(weekOf("2026-12-13", 0)[0]).toBe("2026-12-13");
  });
  it("clamps the day of the month", () => {
    expect(addMonths("2026-01-31", 1)).toBe("2026-02-28");
    expect(addMonths("2026-12-15", 1)).toBe("2027-01-15");
    expect(addMonths("2026-01-15", -1)).toBe("2025-12-15");
  });
});
