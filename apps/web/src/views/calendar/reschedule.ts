// Moving an entry of the calendar to another day: the pure plan (the new note text) and the write with an undo.
import {
  applyChanges,
  findDatedLines,
  formatDateTime,
  instantOf,
  parseNote,
  setLineDateChanges,
  splitNoteSource,
  updateMetadata,
} from "@postapad/core";
import { getText, saveText } from "../store";
import { writeBack, type WriteResult } from "../writeback";
import type { DateEntry } from "./model";

/** The time `time` has when moved to `day`: a date becomes the day, a date-time keeps its clock time (device zone). */
export function movedTime(time: string, day: string): string | null {
  if (time.length === 10) return day;
  const ms = instantOf(time);
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (ms === null || !d) return null;
  const from = new Date(ms);
  const at = new Date(
    Number(d[1]),
    Number(d[2]) - 1,
    Number(d[3]),
    from.getHours(),
    from.getMinutes(),
    0,
  );
  if (at.getMonth() !== Number(d[2]) - 1) return null;
  return formatDateTime(at);
}

/**
 * The note text with the date of `entry` (written as `from`) changed to `to`, or null when the note no longer
 * has it as `from` (it changed meanwhile), or nothing would change.
 */
export function planSetEntryTime(
  text: string,
  entry: Pick<DateEntry, "line" | "which">,
  from: string,
  to: string,
  labelNames: readonly string[],
  stamp: string,
): string | null {
  if (from === to) return null;
  if (entry.line === null) {
    if (parseNote(text).metadata.known[entry.which] !== from) return null;
    const next = updateMetadata(text, { updated: stamp, [entry.which]: to });
    return next === text ? null : next;
  }
  const { body } = splitNoteSource(text);
  const dated = findDatedLines(body).find((d) => d.line === entry.line);
  const mark = entry.which === "due" ? dated?.due : dated?.start;
  if (!mark?.valid || mark.time !== from) return null;
  const changes = setLineDateChanges(body, entry.line, entry.which, to, labelNames);
  if (changes.length !== 1) return null;
  const head = text.slice(0, text.length - body.length);
  return head + applyChanges(body, changes);
}

/** Writes `to` as the date of `entry` (read as `from`) to its note, guarded by the note's revision. */
export async function setEntryTime(
  entry: DateEntry,
  from: string,
  to: string,
  labelNames: readonly string[],
): Promise<WriteResult> {
  const stamp = formatDateTime(new Date());
  return writeBack({ getText, saveText }, entry.noteId, (text) =>
    planSetEntryTime(text, entry, from, to, labelNames, stamp),
  );
}
