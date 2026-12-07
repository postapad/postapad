// Tab / Shift+Tab in the editor (DOM-free): the edit is computed here and applied by the editor as one undo step.
import type { FormatEdit, Sel } from "./formatting";

/** A list item (`- `, `* `, `+ `, `1. `, `1) `, task boxes included) or a `> ` quote line. */
const LIST_OR_QUOTE = /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]|>)/;

interface Line {
  start: number;
  text: string;
  /** Characters added (> 0) or removed (< 0) at the line start. */
  delta: number;
}

/** Characters to remove from the start of `text` for one outdent level (a leading tab counts as one level). */
function outdentWidth(text: string, size: number): number {
  if (text.startsWith("\t")) return 1;
  let n = 0;
  while (n < size && text.charAt(n) === " ") n++;
  return n;
}

export type IndentSize = 2 | 4;

/** A list item line indented with spaces only: its marker (and task box) up to the space after it. */
const LIST_ITEM = /^( *)([-*+]|\d{1,9}[.)])(?=[ \t]|$)/;

interface ItemCols {
  indent: number;
  content: number;
}

/** Columns of a list item line indented with spaces only (null for any other line). */
function itemCols(line: string): ItemCols | null {
  const m = LIST_ITEM.exec(line);
  if (!m) return null;
  const indent = m[1]!.length;
  const afterMarker = indent + m[2]!.length;
  // CommonMark: the content starts after the marker and the 1..4 spaces that follow it (five or more count as one,
  // the rest being indented code). A task box is content, so a child nests under the marker, not under the box.
  let spaces = 0;
  while (line.charAt(afterMarker + spaces) === " ") spaces++;
  return { indent, content: afterMarker + (spaces >= 1 && spaces <= 4 ? spaces : 1) };
}

/**
 * The step (in columns) that nests or un-nests list item `l` of `lines` under CommonMark's rule, or null when the line
 * is not a list item indented with spaces (the plain `size` step applies then).
 *
 * A list item belongs to the item above it only when it starts at that item's content column or further: two spaces
 * under "1. " are not enough (three are). Short of it the line reads as plain text of the item above, which is why a
 * third level written that way never showed as a list. So Tab indents to the content column of the item above at the
 * same level (at least `size`), and Shift+Tab goes back to the column of the parent item.
 */
function listStep(
  lines: readonly string[],
  l: number,
  size: number,
  outdent: boolean,
): number | null {
  const cur = itemCols(lines[l] ?? "");
  if (!cur) return null;
  for (let i = l - 1; i >= 0; i--) {
    const text = lines[i] ?? "";
    if (text.trim() === "") continue;
    const up = itemCols(text);
    if (!up) {
      // Indented text belongs to an item above: keep looking. Unindented text is outside every list above.
      if (/^[ \t]/.test(text)) continue;
      return null;
    }
    if (outdent) {
      if (up.indent < cur.indent) return cur.indent - up.indent;
      continue;
    }
    if (up.indent === cur.indent) return Math.max(size, up.content - cur.indent);
    if (up.indent < cur.indent) return null; // the first child of its parent: nothing to nest under
  }
  return null;
}

/**
 * Edit for Tab (`outdent` false) or Shift+Tab (true) with selection `sel`, indent width `size`.
 * Tab with a caret on a non-list line inserts spaces; on list/quote lines and selections it indents whole lines.
 * Null when nothing changes (e.g. outdenting lines without leading spaces).
 */
export function indentEdit(
  text: string,
  sel: Sel,
  size: IndentSize,
  outdent: boolean,
): FormatEdit | null {
  const from = Math.max(0, Math.min(sel.from, sel.to, text.length));
  const to = Math.max(from, Math.min(Math.max(sel.from, sel.to), text.length));
  const caret = from === to;
  const pad = " ".repeat(size);

  const firstStart = text.lastIndexOf("\n", from - 1) + 1;
  if (!outdent && caret) {
    let end = text.indexOf("\n", from);
    if (end < 0) end = text.length;
    if (!LIST_OR_QUOTE.test(text.slice(firstStart, end)))
      return { from, to: from, insert: pad, selFrom: from + size, selTo: from + size };
  }

  // Touched lines: those holding the selection; a selection ending at a line start does not touch that line.
  const lastPos = !caret && text.charAt(to - 1) === "\n" ? to - 1 : to;
  let blockEnd = text.indexOf("\n", lastPos);
  if (blockEnd < 0) blockEnd = text.length;
  // When the first touched line is a list item, its step moves every touched line, so the block keeps its shape.
  const above = text.slice(0, blockEnd).split("\n");
  const step = listStep(above, text.slice(0, firstStart).split("\n").length - 1, size, outdent);
  const lines: Line[] = [];
  let pos = firstStart;
  while (pos <= blockEnd) {
    let e = text.indexOf("\n", pos);
    if (e < 0 || e > blockEnd) e = blockEnd;
    const lineText = text.slice(pos, e);
    let delta = 0;
    if (outdent)
      delta =
        step === null || lineText.startsWith("\t")
          ? -outdentWidth(lineText, size)
          : -Math.min(step, /^ */.exec(lineText)![0].length);
    else if (lineText.length > 0 || caret) delta = step ?? size;
    lines.push({ start: pos, text: lineText, delta });
    pos = e + 1;
  }
  if (lines.every((l) => l.delta === 0)) return null;

  const block = lines
    .map((l) => (l.delta > 0 ? " ".repeat(l.delta) + l.text : l.text.slice(-l.delta)))
    .join("\n");

  const map = (p: number, isFrom: boolean): number => {
    let shift = 0;
    for (const l of lines) {
      if (l.delta === 0 || p < l.start) continue;
      if (l.delta > 0) {
        // The selection start at a line start keeps covering the new indent; a caret moves with the line.
        if (l.start < p || (l.start === p && (caret || !isFrom))) shift += l.delta;
      } else if (p > l.start) {
        shift -= Math.min(-l.delta, p - l.start);
      }
    }
    return p + shift;
  };

  return {
    from: firstStart,
    to: blockEnd,
    insert: block,
    selFrom: map(from, true),
    selTo: map(to, false),
  };
}
