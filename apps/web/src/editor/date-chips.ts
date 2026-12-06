// Date chips (docs/FORMAT.md 6.7): a due or start mark at the end of a line is drawn as a short date chip, e.g.
// `📅 Dec 10`. The mark's text (its leading spaces, sign and time) is hidden behind the chip and never changes;
// a due that has passed on an open task or labelled line gets the overdue class. Semi mode shows the raw mark
// while a selection touches it; full mode and an unfocused editor pass no selection, so every mark is a chip.
// Only decorations are produced (IME-safe: the preview field never rebuilds during a composition). Pure and
// DOM-free (unit-tested).
import {
  DUE_MARK,
  START_MARK,
  findDatedItems,
  isPastDue,
  markdownBody,
  parseNote,
  type DateMark,
  type DatedItem,
  type DayContext,
} from "@postapad/core";
import { getLang } from "../i18n";
import { deviceContext, formatTime } from "../dates/format";
import type { InlineSpec, SelRange } from "./live-preview";

export const DATE_CHIP_CLASS = "cm-md-date";

const touches = (s: SelRange, from: number, to: number) => s.from <= to && s.to >= from;

/** The chip class of one mark. */
export function dateChipClass(mark: DateMark, item: DatedItem, ctx: DayContext): string {
  const base = `${DATE_CHIP_CLASS} ${DATE_CHIP_CLASS}-${mark.kind}`;
  if (item.status === "done") return `${base} ${DATE_CHIP_CLASS}-done`;
  if (mark.kind === "due" && isPastDue(mark.time, ctx))
    return item.status === "open"
      ? `${base} ${DATE_CHIP_CLASS}-overdue`
      : `${base} ${DATE_CHIP_CLASS}-past`;
  return base;
}

/** Chip decorations for every valid date mark of the body of `text` (`labelNames` decides what a label is). */
export function pushDateChips(
  out: InlineSpec[],
  text: string,
  selections: readonly SelRange[],
  labelNames: readonly string[],
  ctx: DayContext = deviceContext(),
  lang: string = getLang(),
): void {
  if (!text.includes(DUE_MARK) && !text.includes(START_MARK)) return;
  const note = parseNote(text);
  const body = markdownBody(note);
  if (body === "") return;
  const start = text.length - note.source.body.length;
  for (const item of findDatedItems(body, labelNames)) {
    for (const mark of [item.start, item.due]) {
      if (!mark?.valid) continue;
      const from = start + mark.from;
      const to = start + mark.to;
      if (selections.some((s) => touches(s, from, to))) continue;
      const sign = mark.kind === "due" ? DUE_MARK : START_MARK;
      out.push({
        type: "chiptext",
        from,
        to,
        text: `${sign} ${formatTime(mark.time, lang, ctx)}`,
        cls: dateChipClass(mark, item, ctx),
      });
    }
  }
}
