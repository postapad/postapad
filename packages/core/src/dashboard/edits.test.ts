import { describe, expect, it } from "vitest";
import { editsPerDay, isEditRevision } from "./edits";
import type { RevisionReason } from "../storage/types";

const rev = (at: number, reason: RevisionReason = "auto") => ({ at, reason });

describe("editsPerDay", () => {
  const ctx = { now: Date.UTC(2026, 11, 9, 12), zone: "UTC" };
  it("buckets by day, oldest first, last is today", () => {
    const out = editsPerDay(
      [
        rev(Date.UTC(2026, 11, 9, 1)),
        rev(Date.UTC(2026, 11, 9, 23)),
        rev(Date.UTC(2026, 11, 8, 5), "manual"),
        rev(Date.UTC(2026, 11, 3, 0, 0, 1), "restore"),
      ],
      ctx,
    );
    expect(out).toEqual([1, 0, 0, 0, 0, 1, 2]);
  });
  it("ignores before-restore and revisions outside the window", () => {
    const out = editsPerDay(
      [
        rev(Date.UTC(2026, 11, 9), "before-restore"),
        rev(Date.UTC(2026, 11, 2, 23)),
        rev(Date.UTC(2026, 11, 10, 1)),
      ],
      ctx,
    );
    expect(out).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });
  it("honours the days argument", () => {
    expect(editsPerDay([rev(ctx.now)], ctx, 3)).toEqual([0, 0, 1]);
    expect(editsPerDay([], ctx, 0)).toEqual([]);
  });
  it("isEditRevision", () => {
    expect(
      ["auto", "manual", "restore"].every((reason) =>
        isEditRevision({ reason } as { reason: RevisionReason }),
      ),
    ).toBe(true);
    expect(isEditRevision({ reason: "before-restore" })).toBe(false);
  });
  it("uses the zone's calendar day (Asia/Seoul)", () => {
    const zctx = { now: Date.UTC(2026, 11, 9, 20), zone: "Asia/Seoul" }; // 2026-12-10 05:00 KST
    // 2026-12-09 15:30Z is 2026-12-10 00:30 KST = today; 14:30Z is 23:30 KST yesterday.
    const out = editsPerDay(
      [rev(Date.UTC(2026, 11, 9, 15, 30)), rev(Date.UTC(2026, 11, 9, 14, 30))],
      zctx,
      3,
    );
    expect(out).toEqual([0, 1, 1]);
  });
  it("counts across a DST change in America/New_York (Nov 1 2026, 25-hour day)", () => {
    const zone = "America/New_York";
    const zctx = { now: Date.UTC(2026, 10, 2, 17), zone };
    const out = editsPerDay(
      [
        rev(Date.UTC(2026, 10, 1, 4, 30)), // Nov 1 00:30 EDT
        rev(Date.UTC(2026, 10, 2, 4, 30)), // Nov 1 23:30 EST
        rev(Date.UTC(2026, 10, 2, 5, 30)), // Nov 2 00:30 EST
        rev(Date.UTC(2026, 9, 31, 20)), // Oct 31
      ],
      zctx,
      3,
    );
    expect(out).toEqual([1, 2, 1]);
  });
  it("counts across the spring-forward day (Mar 8 2026)", () => {
    const zone = "America/New_York";
    const zctx = { now: Date.UTC(2026, 2, 9, 16), zone };
    const out = editsPerDay(
      [
        rev(Date.UTC(2026, 2, 8, 6, 0)),
        rev(Date.UTC(2026, 2, 9, 3, 59)),
        rev(Date.UTC(2026, 2, 9, 4, 0)),
      ],
      zctx,
      3,
    );
    // Mar 8 01:00 EST, Mar 8 23:59 EDT, Mar 9 00:00 EDT
    expect(out).toEqual([0, 2, 1]);
  });
});
