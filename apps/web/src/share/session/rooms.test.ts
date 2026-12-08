import { describe, expect, it } from "vitest";
import { ROOM_OVERLAP_MS, msUntilRoomChange, roomDays, utcDay } from "./rooms";

const at = (iso: string) => Date.parse(iso);

describe("daily rooms", () => {
  it("uses the UTC day, whatever the local time zone", () => {
    expect(utcDay(at("2026-12-08T23:59:59.999Z"))).toBe("2026-12-08");
    expect(utcDay(at("2026-12-09T00:00:00.000Z"))).toBe("2026-12-09");
  });

  it("joins yesterday's room too just after midnight UTC", () => {
    expect(roomDays(at("2026-12-09T00:30:00Z"))).toEqual(["2026-12-09", "2026-12-08"]);
    expect(roomDays(at("2026-01-01T01:59:59Z"))).toEqual(["2026-01-01", "2025-12-31"]);
    expect(roomDays(at("2026-12-09T02:00:00Z"))).toEqual(["2026-12-09"]);
    expect(roomDays(at("2026-12-09T23:00:00Z"))).toEqual(["2026-12-09"]);
  });

  it("two clocks less than the overlap apart share a room", () => {
    for (const skew of [-ROOM_OVERLAP_MS + 1, -60_000, 0, 60_000, ROOM_OVERLAP_MS - 1]) {
      for (const t of ["2026-12-08T23:30:00Z", "2026-12-09T00:10:00Z", "2026-12-09T12:00:00Z"]) {
        const mine = new Set(roomDays(at(t)));
        expect(roomDays(at(t) + skew).some((d) => mine.has(d))).toBe(true);
      }
    }
  });

  it("knows when the set of rooms changes next", () => {
    expect(msUntilRoomChange(at("2026-12-09T00:00:00Z"))).toBe(ROOM_OVERLAP_MS);
    expect(msUntilRoomChange(at("2026-12-09T23:00:00Z"))).toBe(3_600_000);
  });
});
