import { describe, expect, it } from "vitest";
import { dashboardCounts, dashboardRows, groupCounts } from "./query";
import type { DashboardFilter, DashboardNote, DashboardSort } from "./types";
import { DAY, NOW, note } from "./fixtures";

const F = (over: Partial<DashboardFilter> = {}): DashboardFilter => ({
  tab: "all",
  labels: [],
  group: null,
  ...over,
});
const S: DashboardSort = { key: "modified", dir: "desc" };
const ids = (r: { rows: DashboardNote[] }) => r.rows.map((n) => n.id);

const set: DashboardNote[] = [
  note("A", {
    created: NOW - DAY,
    modified: NOW - DAY,
    pinned: true,
    group: "work",
    labels: ["todo"],
  }),
  note("B", {
    created: NOW - 8 * DAY,
    modified: NOW - 2 * DAY,
    group: "work/deep",
    labels: ["idea", "todo"],
  }),
  note("C", { created: NOW - 7 * DAY, modified: NOW - 3 * DAY, archived: true, pinned: true }),
  note("D", { created: NOW - DAY, trashedAt: NOW - 100, pinned: true }),
  note("E", { created: NOW - 7 * DAY - 1, group: "workshop", labels: null }),
  note("F", { created: NOW - 2 * DAY, modified: NOW - 5 * DAY, group: "", labels: ["idea"] }),
];

describe("dashboardRows tabs", () => {
  it("all = live and not archived", () => {
    expect(ids(dashboardRows(set, F(), S, { now: NOW })).sort()).toEqual(["A", "B", "E", "F"]);
  });
  it("recent = all and created within 7 days (boundary inclusive)", () => {
    expect(ids(dashboardRows(set, F({ tab: "recent" }), S, { now: NOW })).sort()).toEqual([
      "A",
      "F",
    ]);
    const edge = [note("X", { created: NOW - 7 * DAY }), note("Y", { created: NOW - 7 * DAY - 1 })];
    expect(ids(dashboardRows(edge, F({ tab: "recent" }), S, { now: NOW }))).toEqual(["X"]);
  });
  it("archived = archived and not trashed", () => {
    const x = [...set, note("G", { archived: true, trashedAt: 1 })];
    expect(ids(dashboardRows(x, F({ tab: "archived" }), S, { now: NOW }))).toEqual(["C"]);
  });
  it("pinned = pinned, not trashed, not archived", () => {
    expect(ids(dashboardRows(set, F({ tab: "pinned" }), S, { now: NOW }))).toEqual(["A"]);
  });
  it("never shows trashed notes", () => {
    for (const tab of ["all", "recent", "archived", "pinned"] as const) {
      expect(ids(dashboardRows(set, F({ tab }), S, { now: NOW }))).not.toContain("D");
    }
  });
});

describe("dashboardRows filters", () => {
  it("label filter is any-of and reports unindexed notes", () => {
    const r = dashboardRows(set, F({ labels: ["idea"] }), S, { now: NOW });
    expect(ids(r).sort()).toEqual(["B", "F"]);
    expect(r.pendingLabels).toBe(1);
    const both = dashboardRows(set, F({ labels: ["idea", "todo"] }), S, { now: NOW });
    expect(ids(both).sort()).toEqual(["A", "B", "F"]);
  });
  it("an empty label filter keeps unindexed notes and reports none pending", () => {
    const r = dashboardRows(set, F(), S, { now: NOW });
    expect(ids(r)).toContain("E");
    expect(r.pendingLabels).toBe(0);
  });
  it("group filter includes subgroups but not look-alike names", () => {
    expect(ids(dashboardRows(set, F({ group: "work" }), S, { now: NOW })).sort()).toEqual([
      "A",
      "B",
    ]);
    expect(ids(dashboardRows(set, F({ group: "work/deep" }), S, { now: NOW }))).toEqual(["B"]);
  });
  it('group "" means only notes without a group; null means no filter', () => {
    expect(ids(dashboardRows(set, F({ group: "" }), S, { now: NOW })).sort()).toEqual(["F"]);
    expect(dashboardRows(set, F({ group: null }), S, { now: NOW }).rows).toHaveLength(4);
  });
});

describe("dashboardRows sort", () => {
  const rows = [
    note("A", { titleKey: "note 10", created: 3, modified: 5 }),
    note("B", { titleKey: "note 2", created: 1, modified: 5 }),
    note("C", { titleKey: "note 2", created: 2, modified: 9 }),
  ];
  const edits = new Map([
    ["A", 1],
    ["B", 1],
    ["C", 4],
  ]);
  const run = (key: DashboardSort["key"], dir: DashboardSort["dir"]) =>
    ids(dashboardRows(rows, F(), { key, dir }, { now: NOW, edits }));
  it("modified, ties by modified desc then id", () => {
    expect(run("modified", "desc")).toEqual(["C", "A", "B"]);
    expect(run("modified", "asc")).toEqual(["A", "B", "C"]);
  });
  it("created", () => {
    expect(run("created", "asc")).toEqual(["B", "C", "A"]);
    expect(run("created", "desc")).toEqual(["A", "C", "B"]);
  });
  it("title uses natural order and breaks ties by modified desc then id", () => {
    expect(run("title", "asc")).toEqual(["C", "B", "A"]);
    expect(run("title", "desc")).toEqual(["A", "C", "B"]);
  });
  it("edits", () => {
    expect(run("edits", "desc")).toEqual(["C", "A", "B"]);
    expect(run("edits", "asc")).toEqual(["A", "B", "C"]);
  });
  it("edits without a map, or with a missing id, throws RangeError", () => {
    expect(() => dashboardRows(rows, F(), { key: "edits", dir: "asc" }, { now: NOW })).toThrow(
      RangeError,
    );
    const part = new Map([["A", 1]]);
    expect(() =>
      dashboardRows(rows, F(), { key: "edits", dir: "asc" }, { now: NOW, edits: part }),
    ).toThrow(RangeError);
  });
  it("a missing id only matters when that note is in the result", () => {
    const part = new Map([["A", 1]]);
    const r = dashboardRows(
      rows,
      F({ labels: ["none"] }),
      { key: "edits", dir: "asc" },
      { now: NOW, edits: part },
    );
    expect(r.rows).toEqual([]);
  });
  it("does not put pinned notes first", () => {
    const x = [note("P", { pinned: true, modified: 1 }), note("Q", { modified: 2 })];
    expect(ids(dashboardRows(x, F(), S, { now: NOW }))).toEqual(["Q", "P"]);
  });
});

describe("dashboardRows identity", () => {
  it("returns the caller's objects in a new array and leaves the input alone", () => {
    const input = [...set];
    const copy = [...input];
    const r = dashboardRows(input, F(), S, { now: NOW });
    expect(input).toEqual(copy);
    expect(r.rows).not.toBe(input);
    for (const row of r.rows) expect(input.includes(row)).toBe(true);
  });
  it("accepts any iterable", () => {
    expect(dashboardRows(new Set(set), F(), S, { now: NOW }).rows).toHaveLength(4);
  });
});

describe("counts match rows", () => {
  it("dashboardCounts equals the length of each tab", () => {
    const c = dashboardCounts(set, NOW);
    for (const tab of ["all", "recent", "archived", "pinned"] as const) {
      expect(c[tab]).toBe(dashboardRows(set, F({ tab }), S, { now: NOW }).rows.length);
    }
    expect(c.trash).toBe(1);
  });
  it("groupCounts equals the rows of each top-level group", () => {
    const g = groupCounts(set);
    expect([...g.entries()].sort()).toEqual([
      ["", 1],
      ["work", 2],
      ["workshop", 1],
    ]);
    for (const [path, n] of g) {
      const rows = dashboardRows(set, F({ group: path }), S, { now: NOW }).rows;
      expect(rows.length).toBe(n);
    }
  });
});
