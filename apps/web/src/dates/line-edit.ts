// Setting, changing and clearing the due or start of a line of the open note (docs/FORMAT.md 6.7). Pure and
// DOM-free: works on the editor's line view (lines joined by "\n", frontmatter included) and returns an edit the
// editor applies as one undo step. The line is the one holding `pos`.
import { findDatedLines, setLineDateChanges, splitNoteSource, type DateKind } from "@postapad/core";
import type { FormatEdit } from "../editor/formatting";

export interface LineDates {
  /** 0-based line of the body. */
  line: number;
  /** The times as written (null: none), `valid` only. */
  start: string | null;
  due: string | null;
}

function locate(lv: string, pos: number): { body: string; offset: number; line: number } {
  const body = splitNoteSource(lv).body;
  const offset = lv.length - body.length;
  const at = Math.max(0, Math.min(pos - offset, body.length));
  let line = 0;
  for (let i = body.indexOf("\n"); i >= 0 && i < at; i = body.indexOf("\n", i + 1)) line++;
  return { body, offset, line };
}

/** The dates of the line holding `pos`. */
export function lineDatesAt(lv: string, pos: number): LineDates {
  const { body, line } = locate(lv, pos);
  const d = findDatedLines(body).find((x) => x.line === line);
  return {
    line,
    start: d?.start?.valid ? d.start.time : null,
    due: d?.due?.valid ? d.due.time : null,
  };
}

/**
 * The edit that sets (`time`: a date or date-time) or clears (`null`) the due or start of the line holding `pos`,
 * or null when nothing may or need change (no date mark fits on that line, the same value, or the edit would not
 * read back as intended). `labelNames` is the defined label set.
 */
export function planLineDate(
  lv: string,
  pos: number,
  kind: DateKind,
  time: string | null,
  labelNames: readonly string[],
): FormatEdit | null {
  const { body, offset, line } = locate(lv, pos);
  if (body === "") return null;
  const changes = setLineDateChanges(body, line, kind, time, labelNames);
  const c = changes[0];
  if (!c || changes.length !== 1) return null;
  const delta = c.insert.length - (c.to - c.from);
  const caret = pos >= offset + c.to ? pos + delta : pos;
  return {
    from: offset + c.from,
    to: offset + c.to,
    insert: c.insert,
    selFrom: caret,
    selTo: caret,
  };
}
