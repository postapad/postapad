// Pure model of the calendar and due views: the dated items of every note as one list of entries (one per due and
// per start), grouped by day, with the overdue rule of docs/FORMAT.md 6.7 and the month grid. DOM-free; the
// current time and zone are passed in.
import {
  addDays,
  dayOfTime,
  daysInMonth,
  isPastDue,
  todayOf,
  weekdayOf,
  type DateKind,
  type DayContext,
} from "@postapad/core";
import type { ScannedNote } from "../aggregate";

export type EntryKind = "task" | "line" | "heading" | "note";

/** One due or start of a note or of a line of it. */
export interface DateEntry {
  /** Stable across rebuilds: note, line (or "note") and which date. */
  key: string;
  noteId: string;
  noteTitle: string;
  kind: EntryKind;
  which: DateKind;
  /** The time as written. */
  time: string;
  /** The day it falls on in the reader's zone. */
  day: string;
  /** The line of the body (null for a note's own date). */
  line: number | null;
  /** The text of the line (the note title for a note's own date). */
  text: string;
  status: "open" | "done" | null;
  /** A due that has passed on an open item (never an archived note's, never a plain line's). */
  overdue: boolean;
  /** Index among the note's checkboxes (tasks only). */
  checkbox: number | null;
}

export interface EntryOptions {
  /** Keep done items (off: they are left out). */
  showDone: boolean;
}

/** Every due and start of `notes` as entries sorted by day, then time, then title. */
export function buildEntries(
  notes: readonly ScannedNote[],
  ctx: DayContext,
  opts: EntryOptions,
): DateEntry[] {
  const out: DateEntry[] = [];
  const add = (e: Omit<DateEntry, "day" | "overdue"> & { overdueable: boolean }): void => {
    const day = dayOfTime(e.time, ctx.zone);
    if (day === null) return;
    const { overdueable, ...rest } = e;
    out.push({
      ...rest,
      day,
      overdue: overdueable && e.which === "due" && isPastDue(e.time, ctx),
    });
  };
  for (const n of notes) {
    const title = n.untitled ? "" : n.title;
    for (const which of ["start", "due"] as const) {
      const time = which === "due" ? n.scan.due : n.scan.start;
      if (time !== null)
        add({
          key: `${n.id}:note:${which}`,
          noteId: n.id,
          noteTitle: title,
          kind: "note",
          which,
          time,
          line: null,
          text: title,
          status: null,
          checkbox: null,
          overdueable: n.archived !== true,
        });
    }
    for (const d of n.scan.dated) {
      if (d.status === "done" && !opts.showDone) continue;
      for (const which of ["start", "due"] as const) {
        const mark = which === "due" ? d.due : d.start;
        if (!mark?.valid) continue;
        add({
          key: `${n.id}:${d.line}:${which}`,
          noteId: n.id,
          noteTitle: title,
          kind: d.kind,
          which,
          time: mark.time,
          line: d.line,
          text: d.text,
          status: d.status,
          checkbox: d.checkbox,
          overdueable: d.status === "open",
        });
      }
    }
  }
  return out.sort(
    (a, b) =>
      a.day.localeCompare(b.day) ||
      a.time.localeCompare(b.time) ||
      a.noteTitle.localeCompare(b.noteTitle) ||
      (a.line ?? -1) - (b.line ?? -1) ||
      (a.which === "start" ? -1 : 1) - (b.which === "start" ? -1 : 1),
  );
}

/** Entries by day. */
export function byDay(entries: readonly DateEntry[]): Map<string, DateEntry[]> {
  const m = new Map<string, DateEntry[]>();
  for (const e of entries) {
    const list = m.get(e.day);
    if (list) list.push(e);
    else m.set(e.day, [e]);
  }
  return m;
}

export interface Agenda {
  /** Open items (and notes) due before today, oldest first. */
  overdue: DateEntry[];
  today: DateEntry[];
  /** Days after today with entries, in order. */
  upcoming: { day: string; entries: DateEntry[] }[];
}

/** The agenda from `today` on: overdue, today, and upcoming days (no more than `horizonDays` ahead, 0 = all). */
export function buildAgenda(
  entries: readonly DateEntry[],
  ctx: DayContext,
  horizonDays = 0,
): Agenda {
  const today = todayOf(ctx);
  const last = horizonDays > 0 ? addDays(today, horizonDays) : "9999-12-31";
  const overdue = entries.filter((e) => e.overdue);
  const todays = entries.filter((e) => e.day === today && !e.overdue);
  const later = entries.filter((e) => e.day > today && e.day <= last);
  const upcoming = [...byDay(later)].map(([day, list]) => ({ day, entries: list }));
  return { overdue, today: todays, upcoming };
}

/** The first day of the month `delta` months from `day`'s month. */
export function shiftMonth(day: string, delta: number): string {
  const [y, m] = day.split("-").map(Number) as [number, number];
  const t = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${String(t.getUTCFullYear()).padStart(4, "0")}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

/**
 * The weeks of the month of `day` as rows of seven days, starting on `firstDay` (0 = Sunday ... 6 = Saturday); days
 * of the neighbouring months fill the first and last row.
 */
export function monthGrid(day: string, firstDay: number): string[][] {
  const first = `${day.slice(0, 7)}-01`;
  const lead = (weekdayOf(first) - firstDay + 7) % 7;
  const count = Math.ceil((lead + daysInMonth(first)) / 7) * 7;
  const weeks: string[][] = [];
  for (let i = 0; i < count; i += 7) {
    weeks.push(Array.from({ length: 7 }, (_, j) => addDays(first, i + j - lead)));
  }
  return weeks;
}

/** The seven days of the week holding `day`, starting on `firstDay` (0 = Sunday ... 6 = Saturday). */
export function weekOf(day: string, firstDay: number): string[] {
  const lead = (weekdayOf(day) - firstDay + 7) % 7;
  return Array.from({ length: 7 }, (_, i) => addDays(day, i - lead));
}

/** `day` moved by `delta` months, keeping the day of the month (clamped to the target month's length). */
export function addMonths(day: string, delta: number): string {
  const first = shiftMonth(day, delta);
  const n = Math.min(Number(day.slice(8)), daysInMonth(first));
  return `${first.slice(0, 8)}${String(n).padStart(2, "0")}`;
}

/** The first day of the week for a UI language (0 = Sunday), from the platform's locale data when it has it. */
export function weekStartOf(lang: string): number {
  try {
    const loc = new Intl.Locale(lang) as Intl.Locale & {
      getWeekInfo?: () => { firstDay: number };
      weekInfo?: { firstDay: number };
    };
    const info = loc.getWeekInfo?.() ?? loc.weekInfo;
    if (info) return info.firstDay % 7; // 1 = Monday ... 7 = Sunday
  } catch {
    // an unknown language tag: fall through
  }
  return 1;
}
