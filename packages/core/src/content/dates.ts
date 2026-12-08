// Dates: due and start (FORMAT.md §6.7). A date mark ` 📅 <time>` (due) or ` 🛫 <time>` (start) at
// the end of a line belongs to that line. Syntax and line analysis, the item model and the pure edit
// helpers; the frontmatter keys `due` and `start` are handled by the format module.
// Pure TypeScript: no DOM, Node or Electron APIs.

import { isCodeNote } from "../format/accessors";
import { isDateOrDateTime } from "../format/constants";
import { MetadataEditError } from "../format/edit";
import { parseNote } from "../format/parse";
import type { KnownMetadata } from "../format/types";
import { findCheckboxes } from "./checkboxes";
import { applyChanges, type TextChange } from "./text-change";
import {
  DUE_MARK,
  SIGNS,
  START_MARK,
  dateMarkFrom,
  isBlank,
  type DateKind,
  type DateMarkSpan,
} from "./date-marks";
import { buildRuns, tokenizeRun } from "./inline";
import { findLabelMatches, noteLabelSet, type LabelSet } from "./labels";
import { scanBody, type ScannedLine } from "./scan";
import { stampsIn, STAMP_MARK } from "./stamps";
import { lineTitleText } from "./title";

/** A date mark of a body (offsets are UTF-16 indices into the body). */
export interface DateMark extends DateMarkSpan {
  /** False when the time is not a real date or date-time: the mark is still the line's, but gives no date. */
  readonly valid: boolean;
}

/** A line with a due or a start (FORMAT.md §6.7). */
export interface DatedLine {
  /** 0-based line number in the body. */
  readonly line: number;
  /** Offset of the line start. */
  readonly from: number;
  /** Offset of the end of the line (before its line ending). */
  readonly to: number;
  readonly start: DateMark | null;
  readonly due: DateMark | null;
}

/** Sorted, disjoint code span ranges of a body as `[from, to)` offsets (a span can cross lines). */
function codeRanges(lines: readonly ScannedLine[]): [number, number][] {
  const out: [number, number][] = [];
  for (const run of buildRuns(lines)) {
    for (const c of tokenizeRun(run.text).codes) {
      out.push([run.offsets[c.open]!, run.offsets[c.end - 1]! + 1]);
    }
  }
  return out.sort((a, b) => a[0] - b[0]);
}

function inRanges(ranges: readonly (readonly [number, number])[], pos: number): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = ranges[mid]!;
    if (pos < r[0]) hi = mid - 1;
    else if (pos >= r[1]) lo = mid + 1;
    else return true;
  }
  return false;
}

/** The marks of one line and where a new mark goes. Offsets are body offsets. */
interface LineMarks {
  readonly start: DateMark | null;
  readonly due: DateMark | null;
  /** The mark position (§6.7). */
  readonly at: number;
}

const asMark = (m: DateMarkSpan, base: number): DateMark => ({
  kind: m.kind,
  from: base + m.from,
  timeFrom: base + m.timeFrom,
  to: base + m.to,
  time: m.time,
  valid: isDateOrDateTime(m.time),
});

/** The date run and the mark position of a text or heading line (FORMAT.md §6.7). */
function analyzeLine(l: ScannedLine, codes: readonly (readonly [number, number])[]): LineMarks {
  const s = l.text;
  const inCode = (m: number): boolean => inRanges(codes, l.start + m);
  // The tail: trailing spaces and tabs, or else an odd run of backslashes and the blanks before it.
  let tail = s.length;
  while (tail > 0 && isBlank(s[tail - 1])) tail--;
  if (tail === s.length) {
    let n = 0;
    while (tail - n > 0 && s[tail - n - 1] === "\\") n++;
    if (n % 2 === 1) {
      tail--;
      while (tail > 0 && isBlank(s[tail - 1])) tail--;
    }
  }
  // An end stamp ends where the tail starts and does not start right after `~~`.
  let pos = tail;
  if (s.includes(STAMP_MARK)) {
    const end = stampsIn(s, 0, inCode).find(
      (st) => st.to === tail && !s.startsWith("~~", st.from - 2),
    );
    if (end) pos = end.from;
  }
  const byEnd = new Map<number, DateMarkSpan>();
  for (const [sign] of SIGNS) {
    for (let m = s.indexOf(sign); m !== -1; m = s.indexOf(sign, m + 1)) {
      let from = m;
      while (from > 0 && isBlank(s[from - 1])) from--;
      if (from === m || inCode(m)) continue;
      const mark = dateMarkFrom(s, from);
      if (mark) byEnd.set(mark.to, mark);
    }
  }
  // The date run: marks ending exactly at the mark position, then where the previous one starts.
  let start: DateMark | null = null;
  let due: DateMark | null = null;
  let at = pos;
  for (let m = byEnd.get(at); m; m = byEnd.get(at)) {
    if ((m.kind === "due" ? due : start) !== null) break;
    const mark = asMark(m, l.start);
    if (m.kind === "due") due = mark;
    else start = mark;
    at = m.from;
  }
  return { start, due, at: l.start + pos };
}

const hasSign = (s: string): boolean => s.includes(DUE_MARK) || s.includes(START_MARK);
const counts = (l: ScannedLine): boolean => l.kind === "text" || l.kind === "heading";

/** Every line of `body` with a due or a start, in order (FORMAT.md §6.7). */
export function findDatedLines(body: string): DatedLine[] {
  if (!hasSign(body)) return [];
  const lines = scanBody(body);
  let codes: [number, number][] | null = null;
  const out: DatedLine[] = [];
  for (const l of lines) {
    if (!counts(l) || !hasSign(l.text)) continue;
    codes ??= codeRanges(lines);
    const m = analyzeLine(l, codes);
    if (m.due || m.start) {
      out.push({
        line: l.line,
        from: l.start,
        to: l.start + l.text.length,
        start: m.start,
        due: m.due,
      });
    }
  }
  return out;
}

/** What owns the dates of a line: a task (its checkbox), a plain or labelled line, or a heading (its section). */
export type DatedItemKind = "task" | "line" | "heading";

/** A dated line as an item of a view (index, search, calendar). */
export interface DatedItem {
  readonly kind: DatedItemKind;
  /** 0-based line number in the body. */
  readonly line: number;
  readonly from: number;
  readonly to: number;
  /** The line's text as the derived title has it (marks and stamps removed, markup removed). */
  readonly text: string;
  readonly start: DateMark | null;
  readonly due: DateMark | null;
  /** Index into `findCheckboxes(body)` for a task, else null. */
  readonly checkbox: number | null;
  /** Number of labels on the line. */
  readonly labels: number;
  /**
   * `done` for a checked task, or a labelled line whose labels are all resolved; `open` for an unchecked
   * task, or a labelled line with an open label; null for a plain dated line or a heading (an event or a
   * milestone: never overdue, only past).
   */
  readonly status: "open" | "done" | null;
  /** The resolve time as written of a done task; else null. */
  readonly doneAt: string | null;
}

/** The dated lines of `body` as items; `labelSet` decides which `[name]` are labels (FORMAT.md §6.2). */
export function findDatedItems(body: string, labelSet: LabelSet = []): DatedItem[] {
  const dated = findDatedLines(body);
  if (dated.length === 0) return [];
  const lines = scanBody(body);
  const boxes = findCheckboxes(body);
  const boxOfLine = new Map(boxes.map((c, i) => [c.line, i]));
  const labels = findLabelMatches(body, labelSet);
  return dated.map((d) => {
    const l = lines[d.line]!;
    const inLine = labels.filter((m) => m.from >= d.from && m.from < d.to);
    const index = l.taskFrom >= 0 ? (boxOfLine.get(d.line) ?? null) : null;
    const box = index === null ? null : boxes[index]!;
    let kind: DatedItemKind = "line";
    let status: DatedItem["status"] = null;
    if (box) {
      kind = "task";
      status = box.checked ? "done" : "open";
    } else if (l.kind === "heading") kind = "heading";
    else if (inLine.length > 0) status = inLine.every((m) => m.resolved) ? "done" : "open";
    return {
      kind,
      line: d.line,
      from: d.from,
      to: d.to,
      text: lineTitleText(l),
      start: d.start,
      due: d.due,
      checkbox: index,
      labels: inLine.length,
      status,
      doneAt: box?.checked ? box.resolvedAt : null,
    };
  });
}

/** The valid `start` and `due` of a note's frontmatter, as written; null when absent or invalid (FORMAT.md §3.3). */
export function noteDates(known: KnownMetadata): {
  readonly start: string | null;
  readonly due: string | null;
} {
  return { start: known.start ?? null, due: known.due ?? null };
}

type DateRow = [line: number, start: string | null, due: string | null];

/** The dated lines as rows, and the state and stamp of every checkbox and label (§6.4, §6.7). */
function readBack(body: string, labelSet: LabelSet): { dates: DateRow[]; items: string } {
  return {
    dates: findDatedLines(body).map((d) => [d.line, d.start?.time ?? null, d.due?.time ?? null]),
    items: JSON.stringify([
      findCheckboxes(body).map((c) => [c.checked, c.resolvedAt]),
      findLabelMatches(body, labelSet).map((m) => [m.resolved, m.resolvedAt]),
    ]),
  };
}

/**
 * Changes that set (`time` is a real date or date-time), replace or clear (`null`) the due or start of
 * the line `line` of `body` (FORMAT.md §6.7). A new due goes at the mark position (before an end stamp,
 * else before the tail), a new start right before the line's due mark; replacing writes only the time
 * text; clearing removes the mark from its first space or tab to the end of its time. A line that takes
 * no date mark (code, table, HTML, blank), a time that is not a real date or date-time, and an edit that
 * would not read back as intended (the line's other date and every other line's dates, checkboxes and
 * labels unchanged) give no changes. `labelSet` is only used to verify that no label changes.
 */
export function setLineDateChanges(
  body: string,
  line: number,
  kind: DateKind,
  time: string | null,
  labelSet: LabelSet = [],
): TextChange[] {
  if (time !== null && !isDateOrDateTime(time)) return [];
  const lines = scanBody(body);
  const l = lines[line];
  if (!l || !counts(l)) return [];
  const m = analyzeLine(l, hasSign(body) ? codeRanges(lines) : []);
  const mark = kind === "due" ? m.due : m.start;
  let change: TextChange;
  if (mark) {
    if (time === null) change = { from: mark.from, to: mark.to, insert: "" };
    else if (time === mark.time) return [];
    else change = { from: mark.timeFrom, to: mark.to, insert: time };
  } else if (time === null) {
    return [];
  } else {
    const sign = kind === "due" ? DUE_MARK : START_MARK;
    const at = kind === "start" && m.due ? m.due.from : m.at;
    change = { from: at, to: at, insert: ` ${sign} ${time}` };
  }
  // Read back: the same dates but the target, and no checkbox or label changed.
  const before = readBack(body, labelSet);
  const after = readBack(applyChanges(body, [change]), labelSet);
  const want = before.dates.filter((r) => r[0] !== line);
  const start = kind === "start" ? time : (m.start?.time ?? null);
  const due = kind === "due" ? time : (m.due?.time ?? null);
  if (start !== null || due !== null) want.push([line, start, due]);
  want.sort((a, b) => a[0] - b[0]);
  const ok = JSON.stringify(want) === JSON.stringify(after.dates) && before.items === after.items;
  return ok ? [change] : [];
}

/** Sets, replaces or clears a line's due or start (see `setLineDateChanges`). */
export function setLineDate(
  body: string,
  line: number,
  kind: DateKind,
  time: string | null,
  labelSet: LabelSet = [],
): string {
  return applyChanges(body, setLineDateChanges(body, line, kind, time, labelSet));
}

/**
 * `setLineDate` on a whole note text; the frontmatter and BOM are never touched. A code note has no date
 * marks (FORMAT.md §6), so it is returned unchanged. Throws `MetadataEditError` for a read-only note.
 */
export function setNoteLineDate(
  text: string,
  line: number,
  kind: DateKind,
  time: string | null,
  labelSet: LabelSet = [],
): string {
  const note = parseNote(text);
  if (note.readOnly !== null) {
    throw new MetadataEditError(note.readOnly, `The note is read-only (${note.readOnly}).`);
  }
  if (isCodeNote(note.metadata.known)) return text;
  const body = note.source.body;
  // The note's label set: the vault's plus its own local labels (FORMAT.md 6.2).
  const next = setLineDate(body, line, kind, time, noteLabelSet(note.metadata.known, labelSet));
  return next === body ? text : text.slice(0, text.length - body.length) + next;
}
