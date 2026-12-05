import type { DateTimeString } from "./types";

/**
 * The UTC offset of `at` on this device, in minutes east of UTC (`+540` for `+09:00`).
 * Follows the rules in force at that instant, so it changes across a daylight-saving switch.
 * Rounded to whole minutes: some engines give a fractional offset for historical local mean
 * time (Rome before 1893 is +00:49:56), which an RFC 3339 offset cannot express.
 */
export function localOffsetMinutes(at: Date): number {
  const o = Math.round(-at.getTimezoneOffset());
  return o === 0 ? 0 : o; // never -0
}

/**
 * A date-time as FORMAT.md §3.3 has it written: RFC 3339 with whole seconds (the fraction is
 * dropped, not rounded) and the device's numeric offset, `YYYY-MM-DDTHH:MM:SS+HH:MM`. A zero
 * offset is `+00:00`, never `Z`. `now` and `offsetMinutes` are injectable; the offset defaults
 * to the device's offset at `now`. Throws on an invalid date, a local year outside 0000-9999, or
 * an offset that is not a whole number of minutes within +-23:59.
 */
export function formatDateTime(
  now: Date | number = new Date(),
  offsetMinutes?: number,
): DateTimeString {
  const at = typeof now === "number" ? new Date(now) : now;
  const ms = at.getTime();
  if (!Number.isFinite(ms)) throw new RangeError("invalid date");
  const offset = offsetMinutes ?? localOffsetMinutes(at);
  if (!Number.isInteger(offset) || Math.abs(offset) > 23 * 60 + 59) {
    throw new RangeError("invalid offset");
  }
  const local = new Date(Math.floor(ms / 1000) * 1000 + offset * 60000);
  const year = local.getUTCFullYear();
  if (!(year >= 0 && year <= 9999)) throw new RangeError("year out of range");
  const p = (n: number, w = 2): string => String(n).padStart(w, "0");
  const abs = Math.abs(offset);
  return (
    `${p(year, 4)}-${p(local.getUTCMonth() + 1)}-${p(local.getUTCDate())}` +
    `T${p(local.getUTCHours())}:${p(local.getUTCMinutes())}:${p(local.getUTCSeconds())}` +
    `${offset < 0 ? "-" : "+"}${p(Math.floor(abs / 60))}:${p(abs % 60)}`
  );
}
