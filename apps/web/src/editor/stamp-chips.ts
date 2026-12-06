// Resolve stamp chips (docs/FORMAT.md 6.4): the ` ✅ <time>` a check or resolve writes is drawn as a small chip
// ("✓ 2026-12-06 14:03", the time in the device's zone) in the Formatted and Full views. Decorations only: the stored
// text never changes. Pure and DOM-free (unit-tested). A selection touching the stamp shows its raw text so it can
// be edited; the Full view passes no selection, so every stamp is a chip there.
import {
  findCheckboxes,
  findLabelMatches,
  parseNote,
  STAMP_MARK,
  type StampSpan,
} from "@postapad/core";
import type { InlineSpec, SelRange } from "./live-preview";

export const STAMP_CHIP_CLASS = "cm-md-stamp";

const pad = (n: number) => String(n).padStart(2, "0");

/** The chip text of a stamp time: local date and minute for a date-time, the date alone for a date-only time. */
export function stampChipText(time: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(time)) return `✓ ${time}`;
  const d = new Date(time);
  if (Number.isNaN(d.getTime())) return `✓ ${time}`;
  return `✓ ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Chip decorations for every stamp that belongs to a checked box or a resolved label of the body of `text`. */
export function pushStamps(
  out: InlineSpec[],
  text: string,
  selections: readonly SelRange[],
  labelNames: readonly string[],
): void {
  if (!text.includes(STAMP_MARK)) return;
  const body = parseNote(text).source.body;
  const start = text.length - body.length;
  const stamps: StampSpan[] = [];
  for (const c of findCheckboxes(body)) if (c.stamp) stamps.push(c.stamp);
  for (const m of findLabelMatches(body, labelNames)) if (m.stamp) stamps.push(m.stamp);
  for (const s of stamps) {
    const from = start + s.from;
    const to = start + s.to;
    const touched = selections.some((r) => r.from <= to && r.to >= from);
    if (touched) {
      out.push({ type: "mark", from, to, cls: `${STAMP_CHIP_CLASS} ${STAMP_CHIP_CLASS}-raw` });
      continue;
    }
    let mark = from; // the chip starts at the mark; the spaces before it stay as they are
    while (text[mark] === " " || text[mark] === "\t") mark++;
    out.push({
      type: "chiptext",
      from: mark,
      to,
      text: stampChipText(s.time),
      cls: STAMP_CHIP_CLASS,
      title: text.slice(mark, to),
    });
  }
}
