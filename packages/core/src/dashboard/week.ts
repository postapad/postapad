// The weekly goal card: Monday-based week progress and calendar-day distance.
// Pure TypeScript: no DOM, Node or Electron APIs.

import { addDays, dayKey, todayOf, weekdayOf, type DayContext } from "../content/day";
import type { DashboardNote } from "./types";

const DAY_MS = 86_400_000;

/** The Monday (`YYYY-MM-DD`) of the week that contains today in `ctx.zone`. */
export function weekStartDay(ctx: DayContext): string {
  const today = todayOf(ctx);
  return addDays(today, -((weekdayOf(today) + 6) % 7));
}

export interface WeekProgress {
  readonly edited: number;
  readonly goal: number;
  readonly percent: number;
  readonly weekStart: string;
}

/** Notes (not trashed) modified this week against `goal`; null when `goal < 1`. */
export function weekProgress(
  notes: Iterable<DashboardNote>,
  goal: number,
  ctx: DayContext,
): WeekProgress | null {
  if (!(goal >= 1)) return null;
  const weekStart = weekStartDay(ctx);
  const weekEnd = addDays(weekStart, 7);
  // A week is at most 7 days old; the extra day covers zone offsets, so older notes skip the slow day lookup.
  const floor = ctx.now - 8 * DAY_MS;
  let edited = 0;
  for (const n of notes) {
    if (n.trashedAt !== null || n.modified < floor) continue;
    const d = dayKey(n.modified, ctx.zone);
    if (d >= weekStart && d < weekEnd) edited++;
  }
  return { edited, goal, percent: Math.min(100, Math.floor((edited / goal) * 100)), weekStart };
}

const dayNumber = (day: string): number => {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return Math.round(Date.UTC(y, m - 1, d) / DAY_MS);
};

/** Whole calendar days between `ms` and `ctx.now` in `ctx.zone` (0 = today, 1 = yesterday; negative = future). */
export function daysAgo(ms: number, ctx: DayContext): number {
  return dayNumber(todayOf(ctx)) - dayNumber(dayKey(ms, ctx.zone));
}
