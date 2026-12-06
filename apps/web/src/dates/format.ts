// Display of due and start times (FORMAT.md 6.7): a date is a whole calendar day, a date-time an instant shown in
// the device's time zone. Display only; nothing here is written to a note. DOM-free.
import { dayOfTime, instantOf, todayOf, type DayContext } from "@postapad/core";

/** The context of "now" on this device. */
export const deviceContext = (): DayContext => ({ now: Date.now() });

/** A calendar day (`YYYY-MM-DD`) as a UTC date, for formatting without a zone shift. */
function dayDate(day: string): Date {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d));
}

/** `December 10` / `Dec 10, 2027` (the year only when it differs from today's) in the UI language. */
export function formatDay(day: string, lang: string, ctx: DayContext = deviceContext()): string {
  const sameYear = day.slice(0, 4) === todayOf(ctx).slice(0, 4);
  return new Intl.DateTimeFormat(lang, {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  }).format(dayDate(day));
}

/** A due or start time for display: the day, plus the time of day for a date-time (in the device zone). */
export function formatTime(time: string, lang: string, ctx: DayContext = deviceContext()): string {
  const day = dayOfTime(time, ctx.zone);
  if (day === null) return time;
  const ms = instantOf(time);
  if (ms === null) return formatDay(day, lang, ctx);
  const clock = new Intl.DateTimeFormat(lang, {
    ...(ctx.zone ? { timeZone: ctx.zone } : {}),
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(ms));
  return `${formatDay(day, lang, ctx)} ${clock}`;
}

/** The weekday and day for a heading of the agenda, e.g. `Thu, Dec 10`. */
export function formatDayLong(
  day: string,
  lang: string,
  ctx: DayContext = deviceContext(),
): string {
  const sameYear = day.slice(0, 4) === todayOf(ctx).slice(0, 4);
  return new Intl.DateTimeFormat(lang, {
    timeZone: "UTC",
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  }).format(dayDate(day));
}
