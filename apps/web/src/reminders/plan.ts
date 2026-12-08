// Reminders, pure part: when a due fires and which fires are new. DOM-free; the clock, the zone and the stored
// state are passed in. Nothing here is written to notes (the state lives on this device only).
import { instantOf } from "@postapad/core";
import type { DateEntry } from "../views/calendar/model";

/** All-day items remind at this local hour. */
export const ALL_DAY_HOUR = 9;
/** Shown items older than this are forgotten by the state. */
export const KEEP_MS = 14 * 24 * 3_600_000;

export interface Reminder {
  /** Stable for one item and one written due: a changed due is a new reminder. */
  key: string;
  /** Epoch ms when it fires. */
  at: number;
  entry: DateEntry;
}

export interface ReminderState {
  /** When the last pass finished (epoch ms); null until reminders have been on once. */
  checkedAt: number | null;
  /** Key -> fire time of the reminders already shown. */
  notified: Record<string, number>;
}

export const emptyState = (): ReminderState => ({ checkedAt: null, notified: {} });

/** When a due fires: a date at 09:00 local time of that day, a date-time at its instant; null when not a real time. */
export function fireTime(time: string): number | null {
  if (time.length === 10) {
    const y = Number(time.slice(0, 4));
    const m = Number(time.slice(5, 7));
    const d = Number(time.slice(8, 10));
    if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
    const at = new Date(y, m - 1, d, ALL_DAY_HOUR, 0, 0, 0);
    return at.getMonth() === m - 1 ? at.getTime() : null;
  }
  return instantOf(time);
}

/** The reminders of calendar entries: the dues of open items and of dated lines and notes (never done ones). */
export function remindersOf(entries: readonly DateEntry[]): Reminder[] {
  const out: Reminder[] = [];
  for (const e of entries) {
    if (e.which !== "due" || e.status === "done") continue;
    const at = fireTime(e.time);
    if (at === null) continue;
    out.push({ key: `${e.noteId}:${e.line ?? "note"}:${e.time}`, at, entry: e });
  }
  return out.sort((a, b) => a.at - b.at || a.key.localeCompare(b.key));
}

/** The reminders that came due since the last pass and were not shown yet. */
export function dueNow(rs: readonly Reminder[], state: ReminderState, now: number): Reminder[] {
  if (state.checkedAt === null) return [];
  return rs.filter(
    (r) => r.at <= now && r.at > state.checkedAt! && state.notified[r.key] === undefined,
  );
}

/** The state after a pass at `now` that showed `shown`; old shown items are dropped. */
export function afterPass(
  state: ReminderState,
  shown: readonly Reminder[],
  now: number,
): ReminderState {
  const notified: Record<string, number> = {};
  for (const [k, at] of Object.entries(state.notified)) if (at > now - KEEP_MS) notified[k] = at;
  for (const r of shown) notified[r.key] = r.at;
  return { checkedAt: now, notified };
}

/** The next time a reminder fires after `now`, or null. */
export function nextFire(
  rs: readonly Reminder[],
  state: ReminderState,
  now: number,
): number | null {
  for (const r of rs) if (r.at > now && state.notified[r.key] === undefined) return r.at;
  return null;
}

/** Parses the stored state; anything unusable is an empty state. */
export function parseState(raw: string | null): ReminderState {
  try {
    const v = raw === null ? null : (JSON.parse(raw) as unknown);
    if (typeof v !== "object" || v === null) return emptyState();
    const o = v as Record<string, unknown>;
    const notified: Record<string, number> = {};
    if (typeof o.notified === "object" && o.notified !== null) {
      for (const [k, at] of Object.entries(o.notified))
        if (typeof at === "number") notified[k] = at;
    }
    return { checkedAt: typeof o.checkedAt === "number" ? o.checkedAt : null, notified };
  } catch {
    return emptyState();
  }
}
