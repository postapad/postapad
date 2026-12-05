import { describe, expect, it } from "vitest";
import type { RevisionReason } from "../storage/types";
import { DAY_MS, DEFAULT_RETENTION, normalizeRetention, planRetention, WEEK_MS } from "./retention";

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const item = (id: string, at: number, reason: RevisionReason = "auto") => ({ id, at, reason });
const ids = (xs: Array<{ id: string }>) => xs.map((x) => x.id);

describe("planRetention", () => {
  it("keeps everything younger than keepAllDays", () => {
    const items = Array.from({ length: 50 }, (_, i) => item(`r${i}`, NOW - i * 3_600_000));
    expect(planRetention(items, NOW, DEFAULT_RETENTION)).toEqual([]);
  });

  it("keeps the newest auto revision per UTC day between 7 and 90 days", () => {
    const day = Math.floor((NOW - 10 * DAY_MS) / DAY_MS) * DAY_MS; // a UTC midnight 10-11 days ago
    const items = [
      item("a", day + 1_000),
      item("b", day + 2_000),
      item("c", day + 3_000),
      item("next-day", day + DAY_MS + 5),
      item("new", NOW),
    ];
    expect(ids(planRetention(items, NOW, DEFAULT_RETENTION))).toEqual(["a", "b"]);
  });

  it("keeps the newest auto revision per week after 90 days", () => {
    const week = Math.floor((NOW - 200 * DAY_MS) / WEEK_MS) * WEEK_MS;
    const items = [
      item("w1", week + 1),
      item("w2", week + DAY_MS),
      item("w3", week + 6 * DAY_MS),
      item("next", week + WEEK_MS + 1),
      item("new", NOW),
    ];
    expect(ids(planRetention(items, NOW, DEFAULT_RETENTION))).toEqual(["w1", "w2"]);
  });

  it("buckets are absolute, so a kept revision is not thinned again later", () => {
    const day = Math.floor((NOW - 20 * DAY_MS) / DAY_MS) * DAY_MS;
    const items = [item("x", day + 10), item("y", day + DAY_MS + 10), item("new", NOW)];
    for (let shift = 0; shift < 48; shift++) {
      expect(planRetention(items, NOW + shift * 3_600_000, DEFAULT_RETENTION)).toEqual([]);
    }
  });

  it("never thins manual, restore and before-restore revisions", () => {
    const old = NOW - 30 * DAY_MS;
    const items = [
      item("m", old + 1, "manual"),
      item("r", old + 2, "restore"),
      item("b", old + 3, "before-restore"),
      item("a1", old + 4),
      item("a2", old + 5),
    ];
    expect(ids(planRetention(items, NOW, DEFAULT_RETENTION))).toEqual(["a1"]);
  });

  it("applies the cap to auto revisions first, then the oldest others", () => {
    const policy = { ...DEFAULT_RETENTION, cap: 3 };
    const items = [
      item("m1", NOW - 50, "manual"),
      item("a1", NOW - 40),
      item("m2", NOW - 30, "manual"),
      item("a2", NOW - 20),
      item("m3", NOW - 10, "manual"),
    ];
    expect(ids(planRetention(items, NOW, policy))).toEqual(["a1", "a2"]);
    const all = [...items, item("m4", NOW, "manual")];
    expect(ids(planRetention(all, NOW, policy))).toEqual(["m1", "a1", "a2"]);
  });

  it("never removes the newest revision or protected ones", () => {
    const policy = { ...DEFAULT_RETENTION, cap: 1 };
    const items = [item("a", NOW - 30), item("b", NOW - 20), item("c", NOW - 10)];
    expect(ids(planRetention(items, NOW, policy, new Set(["a"])))).toEqual(["b"]);
    const old = NOW - 40 * DAY_MS;
    const sameDay = [item("p", old), item("q", old + 1)];
    expect(ids(planRetention(sameDay, NOW, DEFAULT_RETENTION))).toEqual(["p"]);
    expect(planRetention([item("only", old)], NOW, { ...policy, cap: 1 })).toEqual([]);
  });

  it("treats future times (clock moved back) as young", () => {
    const items = [item("f1", NOW + DAY_MS), item("f2", NOW + DAY_MS + 1)];
    expect(planRetention(items, NOW, DEFAULT_RETENTION)).toEqual([]);
  });

  it("normalizes invalid policies field by field", () => {
    expect(normalizeRetention({ keepAllDays: -1, dailyDays: 1.5, cap: 0 })).toEqual(
      DEFAULT_RETENTION,
    );
    expect(normalizeRetention({ keepAllDays: 30, dailyDays: 10, cap: 5 })).toEqual({
      keepAllDays: 30,
      dailyDays: 30,
      cap: 5,
    });
  });
});
