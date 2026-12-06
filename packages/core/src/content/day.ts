// Calendar days for due and start dates (FORMAT.md §6.7): a date (`2026-12-10`) is a whole day in the reader's
// time zone, a date-time is an instant shown in the reader's zone. Pure functions: the current time and the zone
// are passed in, never read from the machine here (the zone defaults to the device's when omitted).
// Pure TypeScript: no DOM, Node or Electron APIs.

import { isDateOrDateTime } from "../format/constants";

/** The moment and zone a day question is asked in. */
export interface DayContext {
  /** Epoch milliseconds. */
  readonly now: number;
  /** IANA zone name; the device's zone when omitted. */
  readonly zone?: string;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** The calendar day (`YYYY-MM-DD`) of an instant in `zone` (the device zone when omitted). */
export function dayKey(ms: number, zone?: string): string {
  const key = zone ?? "";
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      ...(zone ? { timeZone: zone } : {}),
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    formatters.set(key, f);
  }
  const p: Record<string, string> = {};
  for (const part of f.formatToParts(new Date(ms))) p[part.type] = part.value;
  return `${p.year!.padStart(4, "0")}-${p.month}-${p.day}`;
}

/** Today's day in the context's zone. */
export const todayOf = (ctx: DayContext): string => dayKey(ctx.now, ctx.zone);

/** The instant of a date-time as epoch ms (null for a plain date or anything that is not a real time). */
export function instantOf(time: string): number | null {
  if (!isDateOrDateTime(time) || time.length === 10) return null;
  const ms = Date.parse(time);
  return Number.isFinite(ms) ? ms : null;
}

/** The day a time falls on: a date is its own day, a date-time its day in the zone; null when not a real time. */
export function dayOfTime(time: string, zone?: string): string | null {
  if (!isDateOrDateTime(time)) return null;
  if (time.length === 10) return time;
  const ms = instantOf(time);
  return ms === null ? null : dayKey(ms, zone);
}

/** `day` moved by `n` days (negative goes back). */
export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${String(t.getUTCFullYear()).padStart(4, "0")}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`;
}

/** Number of days in the month of `day`. */
export function daysInMonth(day: string): number {
  const [y, m] = day.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** Day of the week of `day`: 0 = Sunday. */
export function weekdayOf(day: string): number {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/**
 * Whether a due time has passed: a date once its whole day is over, a date-time once its instant is past.
 * False for anything that is not a real time.
 */
export function isPastDue(time: string, ctx: DayContext): boolean {
  if (!isDateOrDateTime(time)) return false;
  if (time.length === 10) return time < todayOf(ctx);
  const ms = instantOf(time);
  return ms !== null && ms < ctx.now;
}

/** `time` with the date part changed to `day`, keeping the time of day and offset of a date-time. */
export function moveToDay(time: string, day: string): string {
  return time.length > 10 ? day + time.slice(10) : day;
}
