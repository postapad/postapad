import { describe, expect, it } from "vitest";
import {
  extractSearchDates,
  matchesSearchFilters,
  parseSearchQuery,
  type SearchDoc,
  type SearchDateFact,
} from "./index";
import { addDays, dayKey, dayOfTime, isPastDue, moveToDay } from "../content/day";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const doc = (dates: SearchDateFact[] | null, o: Partial<SearchDoc> = {}): SearchDoc => ({
  labelCandidates: [],
  topics: [],
  color: "yellow",
  modified: 0,
  archived: false,
  pinned: false,
  hasAttachment: false,
  dates,
  ...o,
});
const hit = (q: string, d: SearchDoc, zone = "UTC"): boolean =>
  matchesSearchFilters(parseSearchQuery(q).filters, d, { now: NOW, zone });
const due = (time: string, state: SearchDateFact["state"] = "open"): SearchDateFact => ({
  kind: "due",
  time,
  state,
});

describe("day helpers", () => {
  it("reads a date-time in the zone asked", () => {
    expect(dayKey(Date.parse("2026-12-10T23:30:00Z"), "UTC")).toBe("2026-12-10");
    expect(dayKey(Date.parse("2026-12-10T23:30:00Z"), "Asia/Seoul")).toBe("2026-12-11");
    expect(dayKey(Date.parse("2026-12-10T02:30:00Z"), "America/New_York")).toBe("2026-12-09");
    expect(dayOfTime("2026-12-10T23:30:00-05:00", "Asia/Seoul")).toBe("2026-12-11");
    expect(dayOfTime("2026-02-30")).toBeNull();
  });
  it("moves across month, year and leap days", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2028-03-01", -1)).toBe("2028-02-29");
  });
  it("a date is past only after its whole day, a date-time after its instant", () => {
    expect(isPastDue("2026-12-10", { now: NOW, zone: "UTC" })).toBe(false);
    expect(isPastDue("2026-12-09", { now: NOW, zone: "UTC" })).toBe(true);
    expect(isPastDue("2026-12-10T11:59:59+00:00", { now: NOW, zone: "UTC" })).toBe(true);
    expect(isPastDue("2026-12-10T12:00:01+00:00", { now: NOW, zone: "UTC" })).toBe(false);
    // the same day is still today for a reader at UTC-5 and already past for one at UTC+9
    expect(
      isPastDue("2026-12-10", { now: Date.parse("2026-12-10T14:00:00Z"), zone: "Asia/Seoul" }),
    ).toBe(false);
    expect(
      isPastDue("2026-12-10", { now: Date.parse("2026-12-10T15:00:00Z"), zone: "Asia/Seoul" }),
    ).toBe(true);
  });
  it("keeps the time of day when moving a date-time", () => {
    expect(moveToDay("2026-12-10T17:00:00+09:00", "2026-12-12")).toBe("2026-12-12T17:00:00+09:00");
    expect(moveToDay("2026-12-10", "2026-12-12")).toBe("2026-12-12");
  });
});

describe("due: and start: operators", () => {
  it("parses words and periods, leaves bad values as plain terms", () => {
    expect(parseSearchQuery("due:today").filters).toHaveLength(1);
    expect(parseSearchQuery("due:<=2026-12").filters).toHaveLength(1);
    expect(parseSearchQuery("due:soon").terms).toEqual(["due:soon"]);
    expect(parseSearchQuery("due:2026-02-30").terms).toEqual(["due:2026-02-30"]);
    expect(parseSearchQuery("has:due").filters).toHaveLength(1);
  });
  it("relative words", () => {
    expect(hit("due:today", doc([due("2026-12-10")]))).toBe(true);
    expect(hit("due:tomorrow", doc([due("2026-12-11")]))).toBe(true);
    expect(hit("due:week", doc([due("2026-12-16")]))).toBe(true);
    expect(hit("due:week", doc([due("2026-12-17")]))).toBe(false);
    expect(hit("due:month", doc([due("2026-12-31")]))).toBe(true);
    expect(hit("due:overdue", doc([due("2026-12-09")]))).toBe(true);
    expect(hit("due:overdue", doc([due("2026-12-09", "plain")]))).toBe(false);
    expect(hit("due:overdue", doc([due("2026-12-09", "note")], { archived: true }))).toBe(false);
    expect(hit("due:none", doc([]))).toBe(true);
    expect(hit("due:none", doc(null))).toBe(false);
    expect(hit("-due:none", doc([due("2026-12-09")]))).toBe(true);
  });
  it("periods and comparisons", () => {
    const d = doc([due("2026-12-10")]);
    expect(hit("due:2026-12", d)).toBe(true);
    expect(hit("due:2026", d)).toBe(true);
    expect(hit("due:2026-12-10", d)).toBe(true);
    expect(hit("due:<2026-12-10", d)).toBe(false);
    expect(hit("due:<=2026-12-10", d)).toBe(true);
    expect(hit("due:>2026-12", d)).toBe(false);
    expect(hit("due:>=2026-12", d)).toBe(true);
  });
  it("a date-time lands on the day of the reader's zone", () => {
    const d = doc([due("2026-12-10T23:30:00-05:00")]);
    expect(hit("due:2026-12-11", d, "UTC")).toBe(true);
    expect(hit("due:2026-12-10", d, "America/New_York")).toBe(true);
  });
  it("has:due and has:start", () => {
    expect(hit("has:due", doc([due("2026-12-10")]))).toBe(true);
    expect(hit("has:start", doc([due("2026-12-10")]))).toBe(false);
  });
});

describe("extractSearchDates", () => {
  const note = (fm: string, body: string) =>
    `---\nid: 01J00000000000000000000000\n${fm}postapad: 1\n---\n${body}\n`;
  it("reads note keys and open dated lines, leaves done ones out", () => {
    const text = note(
      "due: 2026-12-20\n",
      "- [ ] a 📅 2026-12-11\n- [x] b 📅 2026-12-09 ✅ 2026-12-09\nplain 🛫 2026-12-05\n",
    );
    const facts = extractSearchDates(text);
    expect(facts).toEqual([
      { kind: "due", time: "2026-12-20", state: "note" },
      { kind: "due", time: "2026-12-11", state: "open" },
      { kind: "start", time: "2026-12-05", state: "plain" },
    ]);
  });
  it("is empty for a note with no dates", () => {
    expect(extractSearchDates(note("", "hello"))).toEqual([]);
  });
});

describe("bracketed dated lines and the label set", () => {
  const note = (fm: string, body: string) =>
    `---
id: 01J00000000000000000000000
${fm}postapad: 1
---
${body}
`;
  const facts = extractSearchDates(
    note("", "[긴급] open 📅 2026-12-01\n~~[긴급]~~ shut 📅 2026-12-02\n[zzz] other 📅 2026-12-03"),
  );
  const run = (q: string, names?: string[]) =>
    matchesSearchFilters(
      parseSearchQuery(q).filters,
      doc(facts),
      { now: NOW, zone: "UTC" },
      names ? new Set(names) : undefined,
    );
  it("treats the lines as plain without a label set", () => {
    expect(facts.every((f) => f.state === "plain")).toBe(true);
    expect(run("due:overdue")).toBe(false);
  });
  it("decides open and done from the label set given when the filter runs", () => {
    expect(run("due:overdue", ["긴급"])).toBe(true);
    expect(run("due:2026-12-02", ["긴급"])).toBe(false); // the resolved line is done
    expect(run("due:2026-12-03", ["긴급"])).toBe(true); // [zzz] is no label: a plain line
    expect(run("due:overdue", ["zzz"])).toBe(true);
    expect(run("due:overdue", ["other"])).toBe(false);
  });
});
