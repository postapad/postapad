// Recurring tasks (FORMAT.md §6.8): ` 🔁 every [N] day|week|month|year[s] [when done]` on a task line.
// Checking such a task that has a due writes the next occurrence as a new open task line above it
// (Obsidian Tasks behaviour). Pure string and calendar arithmetic, no time zones: a date-time keeps its
// clock time and offset as written. Mirrored by crates/postapad-core/src/content/recurrence.rs.
// Pure TypeScript: no DOM, Node or Electron APIs.

import { isDateOrDateTime } from "../format/constants";
import type { CheckboxItem } from "./checkboxes";
import { findDatedLines } from "./dates";
import { DUE_MARK, START_MARK } from "./date-marks";
import { STAMP_MARK } from "./stamps";
import type { TextChange } from "./text-change";

/** The recurrence sign, U+1F501. */
export const RECUR_MARK = "🔁";
const VARIATION_SELECTOR = "️";

export type RecurUnit = "day" | "week" | "month" | "year";

export interface Recurrence {
  readonly every: number;
  readonly unit: RecurUnit;
  /** Count from the day the task is done instead of from its due. */
  readonly whenDone: boolean;
}

const RULE =
  /^every(?:[ \t]+([1-9][0-9]{0,3}))?[ \t]+(day|week|month|year)s?(?:[ \t]+(when[ \t]+done))?$/;

/** The rule `every [N] unit[s] [when done]` (lower case), or null. */
export function parseRecurrence(rule: string): Recurrence | null {
  const m = RULE.exec(rule.replace(/^[ \t]+|[ \t]+$/g, ""));
  if (!m) return null;
  return { every: m[1] ? Number(m[1]) : 1, unit: m[2] as RecurUnit, whenDone: m[3] !== undefined };
}

const isBlank = (c: string | undefined): boolean => c === " " || c === "\t";

/** The recurrence of a line's text (the first `🔁` preceded by a space or tab), with the rule's offsets, or null. */
export function recurrenceInLine(line: string): Recurrence | null {
  for (let at = line.indexOf(RECUR_MARK); at !== -1; at = line.indexOf(RECUR_MARK, at + 1)) {
    if (!isBlank(line[at - 1])) continue;
    let i = at + RECUR_MARK.length;
    if (line[i] === VARIATION_SELECTOR) i++;
    let end = i;
    while (
      end < line.length &&
      ![DUE_MARK, START_MARK, STAMP_MARK].some((s) => line.startsWith(s, end))
    ) {
      end++;
    }
    // Trailing spaces and tabs, then one hard-break backslash (the Rust twin does the same).
    const trimmed = line.slice(i, end).replace(/[ \t]+$/, "");
    const rule = parseRecurrence(trimmed.endsWith("\\") ? trimmed.slice(0, -1) : trimmed);
    if (rule) return rule;
  }
  return null;
}

// Days since 1970-01-01 of a proleptic Gregorian date, and back (Howard Hinnant's algorithms).
function daysFromCivil(y: number, m: number, d: number): number {
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function civilFromDays(z0: number): [number, number, number] {
  const z = z0 + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
  );
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return [yoe + era * 400 + (m <= 2 ? 1 : 0), m, d];
}

const pad = (n: number, w: number): string => String(n).padStart(w, "0");
const fmt = (y: number, m: number, d: number): string => `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}`;

function monthLength(y: number, m: number): number {
  if (m === 2) return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(m) ? 30 : 31;
}

function parseDay(s: string): [number, number, number] {
  return [Number(s.slice(0, 4)), Number(s.slice(5, 7)), Number(s.slice(8, 10))];
}

/** `day` (YYYY-MM-DD) plus `n` days. */
export function addDays(day: string, n: number): string {
  const [y, m, d] = parseDay(day);
  return fmt(...civilFromDays(daysFromCivil(y, m, d) + n));
}

/** Whole days from `a` to `b` (YYYY-MM-DD each). */
export function daysBetween(a: string, b: string): number {
  const [ay, am, ad] = parseDay(a);
  const [by, bm, bd] = parseDay(b);
  return daysFromCivil(by, bm, bd) - daysFromCivil(ay, am, ad);
}

/** `day` plus one step of `rule`; a month or year step clamps to the end of a shorter month. */
export function stepDay(day: string, rule: Recurrence): string {
  if (rule.unit === "day") return addDays(day, rule.every);
  if (rule.unit === "week") return addDays(day, 7 * rule.every);
  const [y, m, d] = parseDay(day);
  const months = rule.unit === "month" ? rule.every : 12 * rule.every;
  const total = y * 12 + (m - 1) + months;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  return fmt(ny, nm, Math.min(d, monthLength(ny, nm)));
}

/**
 * The due of the next occurrence: the due (or, `when done`, the day of `doneAt`) plus one step; a date-time
 * keeps its clock time and offset. Null when a time is not a real date or date-time.
 */
export function nextDue(due: string, rule: Recurrence, doneAt: string | null): string | null {
  if (!isDateOrDateTime(due)) return null;
  const base =
    rule.whenDone && doneAt !== null && doneAt.length >= 10
      ? doneAt.slice(0, 10)
      : due.slice(0, 10);
  const next = stepDay(base, rule) + due.slice(10);
  return isDateOrDateTime(next) ? next : null;
}

/**
 * The change that writes the next occurrence of the recurring open task `item` of `body` as a new line above
 * it (same prefix and text, the due moved to the next one, a start moved by the same days, no stamp), or null
 * when the item is not an open task with a `🔁` rule and a real due.
 */
export function recurrenceInsert(
  body: string,
  item: CheckboxItem,
  doneAt: string | null,
): TextChange | null {
  if (item.checked) return null;
  const dated = findDatedLines(body).find((d) => d.line === item.line);
  const due = dated?.due;
  if (!dated || !due?.valid) return null;
  const rule = recurrenceInLine(body.slice(dated.from, dated.to));
  if (!rule) return null;
  const next = nextDue(due.time, rule, doneAt);
  if (next === null) return null;
  const edits: TextChange[] = [{ from: due.timeFrom, to: due.to, insert: next }];
  const start = dated.start;
  if (start?.valid) {
    const shift = daysBetween(due.time.slice(0, 10), next.slice(0, 10));
    const moved = addDays(start.time.slice(0, 10), shift) + start.time.slice(10);
    if (isDateOrDateTime(moved)) edits.push({ from: start.timeFrom, to: start.to, insert: moved });
  }
  if (item.leftover) edits.push({ from: item.leftover.from, to: item.leftover.to, insert: "" });
  edits.sort((a, b) => a.from - b.from);
  let line = "";
  let at = dated.from;
  for (const e of edits) {
    line += body.slice(at, e.from) + e.insert;
    at = e.to;
  }
  line += body.slice(at, dated.to);
  const eol =
    body.startsWith("\r\n", dated.to) || (!body.startsWith("\n", dated.to) && body.includes("\r\n"))
      ? "\r\n"
      : "\n";
  return { from: dated.from, to: dated.from, insert: line + eol };
}
