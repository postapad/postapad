import { describe, expect, it } from "vitest";
import { formatDateTime, localOffsetMinutes } from "./datetime";
import { createdDate } from "./filename";
import { parseNote } from "./parse";
import { updateMetadata } from "./edit";

const T = Date.UTC(2026, 11, 5, 4, 20, 0, 789); // 2026-12-05T04:20:00.789Z

describe("formatDateTime", () => {
  it("writes whole seconds and a numeric offset", () => {
    expect(formatDateTime(T, 540)).toBe("2026-12-05T13:20:00+09:00");
    expect(formatDateTime(new Date(T), 540)).toBe("2026-12-05T13:20:00+09:00");
  });
  it("truncates milliseconds, never rounds up", () => {
    expect(formatDateTime(Date.UTC(2026, 0, 1, 0, 0, 59, 999), 0)).toBe(
      "2026-01-01T00:00:59+00:00",
    );
  });
  it("writes +00:00 for a zero offset, never Z", () => {
    expect(formatDateTime(T, 0)).toBe("2026-12-05T04:20:00+00:00");
    expect(formatDateTime(T, -0)).toBe("2026-12-05T04:20:00+00:00");
  });
  it("handles negative offsets and day rollover", () => {
    expect(formatDateTime(T, -300)).toBe("2026-12-04T23:20:00-05:00");
    expect(formatDateTime(Date.UTC(2026, 0, 1, 0, 30, 0), -480)).toBe("2025-12-31T16:30:00-08:00");
  });
  it("handles half-hour and 45-minute offsets", () => {
    expect(formatDateTime(T, 330)).toBe("2026-12-05T09:50:00+05:30");
    expect(formatDateTime(T, -210)).toBe("2026-12-05T00:50:00-03:30");
    expect(formatDateTime(T, 345)).toBe("2026-12-05T10:05:00+05:45");
  });
  it("uses a different offset on each side of a daylight-saving switch", () => {
    // New York: switch on 2026-03-08 07:00Z (-05:00 before, -04:00 after).
    expect(formatDateTime(Date.UTC(2026, 2, 8, 6, 59, 59), -300)).toBe("2026-03-08T01:59:59-05:00");
    expect(formatDateTime(Date.UTC(2026, 2, 8, 7, 0, 0), -240)).toBe("2026-03-08T03:00:00-04:00");
  });
  it("defaults the offset to the device's offset at that instant", () => {
    const at = new Date(T);
    const o = localOffsetMinutes(at);
    expect(formatDateTime(at)).toBe(formatDateTime(at, o));
    expect(formatDateTime(at)).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/u);
  });
  it("rounds a fractional device offset to whole minutes, never -0", () => {
    const at = (o: number) => ({ getTimezoneOffset: () => o }) as Date;
    expect(localOffsetMinutes(at(-49.933))).toBe(50); // local mean time +00:49:56
    expect(localOffsetMinutes(at(19.6))).toBe(-20);
    expect(Object.is(localOffsetMinutes(at(0.4)), 0)).toBe(true);
    expect(Object.is(localOffsetMinutes(at(0)), 0)).toBe(true);
  });
  it("rejects an invalid date or offset", () => {
    expect(() => formatDateTime(NaN, 0)).toThrow(RangeError);
    expect(() => formatDateTime(T, 24 * 60)).toThrow(RangeError);
    expect(() => formatDateTime(T, 1.5)).toThrow(RangeError);
  });
  it("rejects a local year outside 0000-9999 instead of writing a malformed value", () => {
    expect(formatDateTime(Date.UTC(9999, 11, 31, 23, 59, 59), 0)).toBe("9999-12-31T23:59:59+00:00");
    expect(() => formatDateTime(Date.UTC(9999, 11, 31, 23, 59, 59), 60)).toThrow(RangeError);
    const year0 = new Date(Date.UTC(2000, 0, 1)).setUTCFullYear(0); // Date.UTC(0, ...) is 1900
    expect(formatDateTime(year0, 0)).toBe("0000-01-01T00:00:00+00:00");
    expect(() => formatDateTime(year0, -60)).toThrow(RangeError);
    expect(() => formatDateTime(8.64e15, 0)).toThrow(RangeError);
  });
  it("is read back by the readers in its own offset", () => {
    expect(createdDate(formatDateTime(Date.UTC(2026, 11, 5, 20, 0, 0), 540))).toBe("2026-12-06");
    expect(createdDate("2026-12-05T04:20:00Z")).toBe("2026-12-05");
    expect(createdDate("2026-12-05T04:20:00.123+00:00")).toBe("2026-12-05");
  });
  it("is written into the frontmatter byte-exact, other bytes untouched", () => {
    const text =
      "---\nid: 01J00000000000000000000000\ncreated: 2026-12-05T13:20:00+09:00\nupdated: 2026-12-05T13:20:00+09:00\n---\nbody\n";
    const next = updateMetadata(text, {
      updated: formatDateTime(Date.UTC(2026, 11, 5, 5, 0, 7), 540),
    });
    expect(next).toBe(
      text.replace("updated: 2026-12-05T13:20:00+09:00", "updated: 2026-12-05T14:00:07+09:00"),
    );
    expect(parseNote(next).metadata.known.updated).toBe("2026-12-05T14:00:07+09:00");
  });
});
