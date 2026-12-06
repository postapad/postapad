// The "Recent changes" list: notes by the day they were last changed, newest first. Built from the note index
// entries only (title, group, times): no note text is read. Pure and DOM-free (unit-tested).
import { dayKey, type DayContext } from "@postapad/core";

/** What the list needs from a note index entry. */
export interface RecentEntry {
  id: string;
  title: string;
  untitled: boolean;
  group: string;
  /** Milliseconds since the epoch. */
  created: number;
  modified: number;
  trashedAt: number | null;
  archived: boolean;
}

export interface RecentRow {
  id: string;
  title: string;
  untitled: boolean;
  group: string;
  /** When the row happened: the last change, or the time it was trashed. */
  time: number;
  /** The note was created on the same local day as `day`. */
  isNew: boolean;
  trashed: boolean;
}

export interface RecentDay {
  /** Local calendar day, `YYYY-MM-DD`. */
  day: string;
  rows: RecentRow[];
}

export interface RecentOptions {
  showArchived: boolean;
  showTrash: boolean;
  /** Most rows returned. */
  limit: number;
}

export interface RecentList {
  days: RecentDay[];
  /** Rows that match (before `limit`). */
  total: number;
}

/** Notes outside the Trash (and archived ones only on request), newest change first, grouped by local day. */
export function buildRecent(
  entries: Iterable<RecentEntry>,
  opts: RecentOptions,
  ctx: Pick<DayContext, "zone">,
): RecentList {
  const rows: RecentRow[] = [];
  for (const e of entries) {
    const trashed = e.trashedAt !== null;
    if (trashed ? !opts.showTrash : e.archived && !opts.showArchived) continue;
    const time = e.trashedAt ?? e.modified;
    rows.push({
      id: e.id,
      title: e.title,
      untitled: e.untitled,
      group: e.group,
      time,
      isNew: !trashed && dayKey(e.created, ctx.zone) === dayKey(time, ctx.zone),
      trashed,
    });
  }
  rows.sort((a, b) => b.time - a.time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const days: RecentDay[] = [];
  for (const r of rows.slice(0, Math.max(0, opts.limit))) {
    const day = dayKey(r.time, ctx.zone);
    const last = days[days.length - 1];
    if (last?.day === day) last.rows.push(r);
    else days.push({ day, rows: [r] });
  }
  return { days, total: rows.length };
}
