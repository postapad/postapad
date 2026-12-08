import { describe, expect, it } from "vitest";
import type { DateEntry } from "../views/calendar/model";
import { afterPass, dueNow, emptyState, fireTime, nextFire, parseState, remindersOf } from "./plan";

const entry = (over: Partial<DateEntry>): DateEntry => ({
  key: "k",
  noteId: "N1",
  noteTitle: "Note",
  kind: "task",
  which: "due",
  time: "2026-12-10",
  day: "2026-12-10",
  line: 2,
  text: "Pay rent",
  status: "open",
  overdue: false,
  checkbox: 0,
  ...over,
});

describe("reminder times", () => {
  it("fires a date at 09:00 local and a date-time at its instant", () => {
    const d = new Date(fireTime("2026-12-10")!);
    expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()]).toEqual([
      2026, 11, 10, 9, 0,
    ]);
    expect(fireTime("2026-12-10T09:30:00Z")).toBe(Date.parse("2026-12-10T09:30:00Z"));
    expect(fireTime("2026-02-31")).toBeNull();
  });
  it("skips starts and done items", () => {
    const rs = remindersOf([
      entry({}),
      entry({ which: "start" }),
      entry({ status: "done", line: 3 }),
      entry({ status: null, line: 4, kind: "line" }),
    ]);
    expect(rs.map((r) => r.entry.line)).toEqual([2, 4]);
  });
});

describe("a pass", () => {
  const rs = remindersOf([
    entry({ time: "2026-12-10T10:00:00Z" }),
    entry({ time: "2026-12-11T10:00:00Z", line: 5 }),
  ]);
  const at = (s: string): number => Date.parse(s);
  it("shows nothing before reminders were checked once", () => {
    expect(dueNow(rs, emptyState(), at("2026-12-12T00:00:00Z"))).toEqual([]);
  });
  it("shows what came due since the last pass, once", () => {
    const s0 = { checkedAt: at("2026-12-09T00:00:00Z"), notified: {} };
    const fire = dueNow(rs, s0, at("2026-12-10T10:00:01Z"));
    expect(fire).toHaveLength(1);
    const s1 = afterPass(s0, fire, at("2026-12-10T10:00:01Z"));
    expect(dueNow(rs, s1, at("2026-12-10T10:00:02Z"))).toEqual([]);
    expect(nextFire(rs, s1, at("2026-12-10T10:00:02Z"))).toBe(at("2026-12-11T10:00:00Z"));
  });
  it("collects everything missed while closed", () => {
    const s0 = { checkedAt: at("2026-12-09T00:00:00Z"), notified: {} };
    expect(dueNow(rs, s0, at("2026-12-20T00:00:00Z"))).toHaveLength(2);
  });
  it("reads a broken state as empty", () => {
    expect(parseState("{oops")).toEqual(emptyState());
    expect(parseState(JSON.stringify({ checkedAt: 5, notified: { a: 1, b: "x" } }))).toEqual({
      checkedAt: 5,
      notified: { a: 1 },
    });
  });
});
