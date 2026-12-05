// Chips as objects (Formatted and Full modes): the extents of the label chips and note-link chips of a note and the
// pure move of one chip to another place. Pure and DOM-free (unit-tested); chip-objects.ts wires it to the editor.
//
// A chip's extent is the exact source text that travels with it (docs/FORMAT.md 6.2, 6.3, 6.4):
//   * an open label `[name]`;
//   * a resolved label `~~[name]~~` and the resolve stamp that starts right after its closing `~~`;
//   * a note link `[[ID|text]]` (or `[[ID]]`).
// A move changes nothing but the position of that span: every other byte stays, and the result is only accepted when
// every chip of the note still reads back as the same chip.
import { findLabelMatches, findNoteLinks, parseNote, type LabelMatch } from "@postapad/core";
import { isTableRow, textOffset } from "./links/link-chips";

export interface ChipExtent {
  kind: "label" | "link";
  /** The whole movable source text, [from, to). */
  from: number;
  to: number;
  /** The text a user edits (the label name, the link's display text), or -1 / -1 when there is none. */
  innerFrom: number;
  innerTo: number;
}

/** The movable extent of a label match, in body offsets: its `~~` pair and its resolve stamp included. */
export function labelExtentOf(m: LabelMatch): { from: number; to: number } {
  const from = m.wrap?.from ?? m.from;
  const to = m.wrap && m.stamp ? m.stamp.to : (m.wrap?.to ?? m.to);
  return { from, to };
}

/** Every chip of the body of `text` (offsets in `text`), in document order; a label inside link text is part of it. */
export function chipExtents(text: string, labelNames: readonly string[]): ChipExtent[] {
  if (!text.includes("[")) return [];
  const body = parseNote(text).source.body;
  const start = text.length - body.length;
  const out: ChipExtent[] = [];
  if (text.includes("[["))
    for (const l of findNoteLinks(body)) {
      const from = start + l.from;
      const to = start + l.to;
      const off = l.text === null ? -1 : textOffset(text.slice(from, to), isTableRow(text, from));
      const ok = off >= 0 && to - 2 > from + off;
      out.push({
        kind: "link",
        from,
        to,
        innerFrom: ok ? from + off : -1,
        innerTo: ok ? to - 2 : -1,
      });
    }
  for (const m of findLabelMatches(body, labelNames)) {
    const e = labelExtentOf(m);
    const from = start + e.from;
    const to = start + e.to;
    if (out.some((c) => c.kind === "link" && c.from <= from && c.to >= to)) continue;
    out.push({ kind: "label", from, to, innerFrom: start + m.from + 1, innerTo: start + m.to - 1 });
  }
  out.sort((a, b) => a.from - b.from || a.to - b.to);
  return out;
}

/** The chip whose extent contains `pos` (an edge counts only on the left, so adjacent chips stay apart). */
export function chipAt(chips: readonly ChipExtent[], pos: number): ChipExtent | null {
  return chips.find((c) => c.from <= pos && pos < c.to) ?? null;
}

/** Whether the caret or selection is in the editable text of `chip` (its inner edges included). */
export function inChipText(chip: ChipExtent, from: number, to: number): boolean {
  return chip.innerFrom >= 0 && from >= chip.innerFrom && to <= chip.innerTo;
}

/**
 * A drop position that is not inside another chip: a position strictly inside one moves to its nearer edge (to the
 * edge in `dir` when given), so a chip never lands inside another chip's source text.
 */
export function snapDrop(
  chips: readonly ChipExtent[],
  pos: number,
  dir?: "left" | "right",
): number {
  for (const c of chips) {
    if (pos <= c.from || pos >= c.to) continue;
    if (dir) return dir === "left" ? c.from : c.to;
    return pos - c.from <= c.to - pos ? c.from : c.to;
  }
  return pos;
}

export interface ChipMove {
  /** Changes against the original text: remove the extent, insert it at the drop position. */
  changes: { from: number; to: number; insert?: string }[];
  /** Where the moved chip starts and ends in the new text. */
  selFrom: number;
  selTo: number;
}

const sig = (text: string, chips: readonly ChipExtent[]): string =>
  chips
    .map((c) => text.slice(c.from, c.to))
    .sort()
    .join("\u0000");

/**
 * Move `chip` so that it starts at `pos`. Null when nothing would change (`pos` inside or at the edges of the chip),
 * when `pos` is not in the body, or when the result would not read back with the same chips (a drop into a code
 * block, next to text that would turn it into something else, between a table row and plain text for a link).
 */
export function moveChip(
  text: string,
  labelNames: readonly string[],
  chip: ChipExtent,
  pos: number,
): ChipMove | null {
  const body = parseNote(text).source.body;
  if (pos < text.length - body.length || pos > text.length) return null;
  if (pos >= chip.from && pos <= chip.to) return null;
  const moved = text.slice(chip.from, chip.to);
  if (moved.includes("\n") || moved.includes("\r")) return null;
  if (chip.kind === "link" && isTableRow(text, chip.from) !== isTableRow(text, pos)) return null;
  const next =
    pos > chip.to
      ? text.slice(0, chip.from) + text.slice(chip.to, pos) + moved + text.slice(pos)
      : text.slice(0, pos) + moved + text.slice(pos, chip.from) + text.slice(chip.to);
  if (sig(next, chipExtents(next, labelNames)) !== sig(text, chipExtents(text, labelNames)))
    return null;
  const selFrom = pos > chip.to ? pos - moved.length : pos;
  return {
    changes: [
      { from: chip.from, to: chip.to },
      { from: pos, to: pos, insert: moved },
    ],
    selFrom,
    selTo: selFrom + moved.length,
  };
}
