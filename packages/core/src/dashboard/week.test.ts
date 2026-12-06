import { describe, expect, it } from "vitest";
import { daysAgo, weekProgress, weekStartDay } from "./week";
import { DAY, NOW, note } from "./fixtures";

const ctx = { now: NOW, zone: "UTC" }; // Wednesday 2026-12-09

describe("weekStartDay", () => {
  it("is Monday", () => {
    expect(weekStartDay(ctx)).toBe("2026-12-07");
    expect(weekStartDay({ now: Date.UTC(2026, 11, 7, 0, 0, 0), zone: "UTC" })).toBe("2026-12-07");
    expect(weekStartDay({ now: Date.UTC(2026, 11, 13, 23, 59), zone: "UTC" })).toBe("2026-12-07"); // Sunday
    expect(weekStartDay({ now: Date.UTC(2026, 11, 14, 0, 0), zone: "UTC" })).toBe("2026-12-14");
  });
  it("follows the zone", () => {
    const now = Date.UTC(2026, 11, 13, 16); // Sun 16:00Z = Mon 01:00 KST
    expect(weekStartDay({ now, zone: "UTC" })).toBe("2026-12-07");
    expect(weekStartDay({ now, zone: "Asia/Seoul" })).toBe("2026-12-14");
  });
});

describe("weekProgress", () => {
  const monday = Date.UTC(2026, 11, 7, 0, 0, 0);
  const notes = [
    note("in1", { modified: monday }),
    note("in2", { modified: NOW }),
    note("before", { modified: monday - 1 }),
    note("trashed", { modified: NOW, trashedAt: NOW }),
    note("old", { modified: NOW - 40 * DAY }),
    note("arch", { modified: NOW - DAY, archived: true }),
  ];
  it("counts live notes modified this week", () => {
    expect(weekProgress(notes, 4, ctx)).toEqual({
      edited: 3,
      goal: 4,
      percent: 75,
      weekStart: "2026-12-07",
    });
  });
  it("floors the percentage and caps it at 100", () => {
    expect(weekProgress(notes, 7, ctx)!.percent).toBe(42);
    expect(weekProgress(notes, 2, ctx)!.percent).toBe(100);
  });
  it("is null for a goal below 1", () => {
    expect(weekProgress(notes, 0, ctx)).toBeNull();
    expect(weekProgress(notes, -3, ctx)).toBeNull();
    expect(weekProgress(notes, Number.NaN, ctx)).toBeNull();
  });
  it("uses the zone for the week boundary", () => {
    const n = [note("k", { modified: Date.UTC(2026, 11, 6, 15, 30) })]; // Sun 15:30Z = Mon 00:30 KST
    expect(weekProgress(n, 1, { now: NOW, zone: "Asia/Seoul" })!.edited).toBe(1);
    expect(weekProgress(n, 1, ctx)!.edited).toBe(0);
  });
});

describe("daysAgo", () => {
  it("counts calendar days, not 24 h spans", () => {
    expect(daysAgo(Date.UTC(2026, 11, 9, 0, 0), ctx)).toBe(0);
    expect(daysAgo(Date.UTC(2026, 11, 8, 23, 59), ctx)).toBe(1);
    expect(daysAgo(Date.UTC(2026, 11, 2, 12), ctx)).toBe(7);
    expect(daysAgo(Date.UTC(2026, 11, 10, 1), ctx)).toBe(-1);
  });
  it("is DST-safe in America/New_York", () => {
    const z = { now: Date.UTC(2026, 10, 2, 17), zone: "America/New_York" }; // Nov 2 noon EST
    expect(daysAgo(Date.UTC(2026, 10, 1, 4, 30), z)).toBe(1); // Nov 1 00:30 EDT
    expect(daysAgo(Date.UTC(2026, 9, 31, 20), z)).toBe(2);
  });
});
