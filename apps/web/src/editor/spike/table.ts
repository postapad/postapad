// GFM table model for a full-WYSIWYG table widget: pure (no DOM, no CodeMirror view). Finds each cell's source
// range in the original text and turns a cell edit into ONE minimal text change, so every byte outside the edited
// cell (padding, alignment row, outer pipes or their absence, the line endings) stays exactly as typed.

export interface TableCell {
  /** Source range of the cell content, surrounding blanks excluded (empty cell: from === to). */
  from: number;
  to: number;
  /** Displayed text: the source with `\|` unescaped. */
  text: string;
}

export interface TableModel {
  from: number;
  to: number;
  /** Row 0 is the header; the delimiter row is not included. */
  rows: TableCell[][];
  /** Per column: alignment from the delimiter row. */
  align: Array<"left" | "right" | "center" | null>;
}

const isBlank = (c: string) => c === " " || c === "\t";

/** Split one table line (without its line ending) at unescaped pipes; ranges are absolute (`base` + index). */
export function splitRow(line: string, base: number): TableCell[] {
  const bounds: number[] = [];
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === "|") bounds.push(i);
  }
  let start = 0;
  let end = line.length;
  // A leading / trailing pipe (after blanks) is an outer pipe, not a cell boundary.
  const firstNonBlank = line.search(/[^ \t]/);
  if (bounds.length && bounds[0] === firstNonBlank) start = bounds.shift()! + 1;
  let lastNonBlank = line.length - 1;
  while (lastNonBlank >= 0 && isBlank(line.charAt(lastNonBlank))) lastNonBlank--;
  if (bounds.length && bounds[bounds.length - 1] === lastNonBlank) end = bounds.pop()!;
  const cells: TableCell[] = [];
  const edges = [start - 1, ...bounds, end];
  for (let k = 0; k + 1 < edges.length; k++) {
    let a = (edges[k] ?? 0) + 1;
    let b = edges[k + 1] ?? line.length;
    while (a < b && isBlank(line.charAt(a))) a++;
    while (b > a && isBlank(line.charAt(b - 1))) b--;
    cells.push({ from: base + a, to: base + b, text: line.slice(a, b).replace(/\\\|/g, "|") });
  }
  return cells;
}

/**
 * Build the model of the table occupying [from, to) of `text` (the range of a GFM Table node). Lines are split on
 * "\n"; a preceding "\r" stays part of the line ending, never part of a cell.
 */
export function parseTable(text: string, from: number, to: number): TableModel {
  const rows: TableCell[][] = [];
  let align: TableModel["align"] = [];
  let pos = from;
  let index = 0;
  while (pos < to) {
    let end = text.indexOf("\n", pos);
    if (end < 0 || end > to) end = to;
    let lineEnd = end;
    if (text.charAt(lineEnd - 1) === "\r") lineEnd--;
    const line = text.slice(pos, lineEnd);
    if (index === 1) {
      align = splitRow(line, pos).map((c) => {
        const s = text.slice(c.from, c.to);
        const l = s.startsWith(":");
        const r = s.endsWith(":");
        return l && r ? "center" : l ? "left" : r ? "right" : null;
      });
    } else {
      rows.push(splitRow(line, pos));
    }
    index++;
    pos = end + 1;
  }
  return { from, to, rows, align };
}

/**
 * The text change for typing `value` into `cell`: only the cell's own source range is replaced. A pipe is escaped
 * (`\|`) and a line break becomes a space (a GFM cell is one line); nothing else is rewritten.
 */
export function cellChange(
  cell: TableCell,
  value: string,
): { from: number; to: number; insert: string } {
  const insert = value.replace(/\r\n|\r|\n/g, " ").replace(/(?<!\\)\|/g, "\\|");
  return { from: cell.from, to: cell.to, insert };
}
