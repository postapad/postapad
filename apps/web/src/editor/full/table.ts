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
  /** The table's source text (from .. to). */
  src: string;
  /** Row 0 is the header; the delimiter row is not included. */
  rows: TableCell[][];
  /** Per column: alignment from the delimiter row. */
  align: Array<"left" | "right" | "center" | null>;
  /** The delimiter row's cells (the column count of the table). */
  delim: TableCell[];
  /**
   * Per source line (header, delimiter, then the data rows): absolute start, start of the row text after the
   * container's markers (a quote's `>`; the header starts at `from`), content end (before a CR) and ending.
   */
  lines: Array<{ start: number; content: number; end: number; eol: string }>;
}

const BS = "\\";
const PIPE_RUN = new RegExp("(" + BS + BS + "*)" + BS + "|", "g");
const ESCAPED_PIPE = new RegExp("((?:" + BS + BS + BS + BS + ")*)" + BS + BS + BS + "|", "g");

/**
 * Cell source for a displayed text: every pipe is escaped and the backslashes right before it are doubled, so
 * what is typed reads back literally (a typed backslash + pipe stays that). Other backslashes are left alone.
 */
export const encodeCell = (text: string): string =>
  text.replace(PIPE_RUN, (_m, bs: string) => bs + bs + BS + "|");

/** The displayed text of a cell source: the inverse of encodeCell (a lone escaped pipe is a pipe). */
export const decodeCell = (src: string): string =>
  src.replace(ESCAPED_PIPE, (_m, bs: string) => bs.slice(bs.length / 2) + "|");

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
    const spanFrom = a;
    const spanTo = b;
    while (a < b && isBlank(line.charAt(a))) a++;
    while (b > a && isBlank(line.charAt(b - 1))) b--;
    // An empty cell is edited one blank after its left pipe, so typed text does not hug the right pipe.
    if (a === b) a = b = Math.min(spanFrom + 1, spanTo);
    cells.push({ from: base + a, to: base + b, text: decodeCell(line.slice(a, b)) });
  }
  return cells;
}

/** Length of the quote markers (`>` with their blanks, `depth` levels at most) at the start of `line`. */
function quotePrefix(line: string, depth: number): number {
  let at = 0;
  for (let level = 0; level < depth; level++) {
    const m = /^[ \t]*>[ \t]?/.exec(line.slice(at));
    if (!m) break;
    at += m[0].length;
  }
  return at;
}

/**
 * Build the model of the table occupying [from, to) of `text` (the range of a GFM Table node). Lines are split on
 * "\n"; a preceding "\r" stays part of the line ending, never part of a cell. In a block quote the `>` markers
 * that start the following lines belong to the quote, never to a cell.
 */
export function parseTable(text: string, from: number, to: number): TableModel {
  const rows: TableCell[][] = [];
  let align: TableModel["align"] = [];
  let delim: TableCell[] = [];
  const lines: TableModel["lines"] = [];
  const lineStart =
    Math.max(text.lastIndexOf("\n", from - 1), text.lastIndexOf("\r", from - 1)) + 1;
  const depth = (text.slice(lineStart, from).match(/>/g) ?? []).length;
  let pos = from;
  let index = 0;
  while (pos < to) {
    let end = text.indexOf("\n", pos);
    if (end < 0 || end > to) end = to;
    let lineEnd = end;
    if (text.charAt(lineEnd - 1) === "\r") lineEnd--;
    const content = index === 0 ? pos : pos + quotePrefix(text.slice(pos, lineEnd), depth);
    const line = text.slice(content, lineEnd);
    lines.push({
      start: pos,
      content,
      end: lineEnd,
      eol: end < to ? (lineEnd < end ? "\r\n" : "\n") : (lines[lines.length - 1]?.eol ?? "\n"),
    });
    if (index === 1) {
      delim = splitRow(line, content);
      align = delim.map((c) => {
        const s = text.slice(c.from, c.to);
        const l = s.startsWith(":");
        const r = s.endsWith(":");
        return l && r ? "center" : l ? "left" : r ? "right" : null;
      });
    } else {
      rows.push(splitRow(line, content));
    }
    index++;
    pos = end + 1;
  }
  return { from, to, src: text.slice(from, to), rows, align, delim, lines };
}

/**
 * The text change for typing `value` into `cell`: only the cell's own source range is replaced. A pipe is escaped
 * (`\|`) and a line break becomes a space (a GFM cell is one line); nothing else is rewritten.
 */
export function cellChange(
  cell: TableCell,
  value: string,
): { from: number; to: number; insert: string } {
  const insert = encodeCell(value.replace(/\r\n|\r|\n/g, " "));
  return { from: cell.from, to: cell.to, insert };
}

// ---- structure edits: each is a list of minimal text changes (ascending, not overlapping); every other byte of the
// table (untouched rows, padding, alignment row, outer pipes, line endings) stays as typed. Ragged rows stay ragged.

export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

/** Source line of row `r` (row 0 is the header, the delimiter line sits between it and row 1). */
const lineOfRow = (r: number) => (r === 0 ? 0 : r + 1);

/** The cells of source line `li`. */
const cellsOf = (m: TableModel, li: number): TableCell[] =>
  li === 1 ? m.delim : (m.rows[li === 0 ? 0 : li - 1] ?? []);

const slice = (m: TableModel, a: number, b: number) => m.src.slice(a - m.from, b - m.from);

/** The separator a line uses between its first two cells (` | ` when it has fewer). */
function separatorOf(m: TableModel, cells: TableCell[]): string {
  const a = cells[0];
  const b = cells[1];
  return a && b ? slice(m, a.to, b.from) : " | ";
}

/** The ending used for a break inserted after source line `li`. */
const eolAfter = (m: TableModel, li: number) => m.lines[li]?.eol ?? "\n";

/**
 * Insert an empty data row after row `after` (0 = the header: the new row becomes the first data row). The new
 * line copies the leading text, separator and trailing text of a neighbouring row; a table written without outer
 * pipes gets them on the new line only, which keeps the cell count unambiguous.
 */
export function insertRowChanges(m: TableModel, after: number): TextChange[] {
  const last = m.rows.length - 1;
  const at = Math.max(0, Math.min(after, last));
  const anchorLine = at === 0 ? 1 : lineOfRow(at);
  const anchor = m.lines[anchorLine];
  if (!anchor) return [];
  const refRow = at >= 1 ? at : last >= 1 ? 1 : 0;
  const li = lineOfRow(refRow);
  const cells = m.rows[refRow] ?? [];
  const line = m.lines[li]!;
  const first = cells[0];
  const end = cells[cells.length - 1];
  // A quote's `>` markers: the header has none in the model (it starts at `from`), so it borrows the delimiter's.
  const outer = li === 0 ? m.lines[1] : line;
  const container = outer ? slice(m, outer.start, outer.content) : "";
  const prefix = first ? slice(m, line.content, first.from) : "";
  const suffix = end ? slice(m, end.to, line.end) : "";
  const lead = container + (prefix.includes("|") ? prefix : "| ");
  const trail = suffix.includes("|") ? suffix : " |";
  const width = Math.max(m.delim.length, 1);
  const insert =
    eolAfter(m, anchorLine) +
    lead +
    new Array<string>(width).fill("").join(separatorOf(m, cells)) +
    trail;
  return [{ from: anchor.end, to: anchor.end, insert }];
}

/** Remove data row `r` (r >= 1) together with the line break before it. */
export function removeRowChanges(m: TableModel, r: number): TextChange[] {
  if (r < 1 || r >= m.rows.length) return [];
  const li = lineOfRow(r);
  const prev = m.lines[li - 1];
  const cur = m.lines[li];
  return prev && cur ? [{ from: prev.end, to: cur.end, insert: "" }] : [];
}

/** Insert an empty column after column `c` (every row that has that cell; shorter rows are left alone). */
export function insertColumnChanges(m: TableModel, c: number): TextChange[] {
  const out: TextChange[] = [];
  m.lines.forEach((line, li) => {
    const cells = cellsOf(m, li);
    const cell = cells[c];
    if (!cell) return;
    const tail = slice(m, cells[cells.length - 1]!.to, line.end);
    const sep = separatorOf(m, cells);
    let insert: string;
    if (li === 1) insert = (cells.length > 1 ? sep : "|") + "---";
    else if (c === cells.length - 1 && !tail.includes("|")) insert = " | |";
    else insert = sep;
    out.push({ from: cell.to, to: cell.to, insert });
  });
  return out;
}

/** Number of unescaped pipes in `s`. */
function pipesIn(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === "|") n++;
  }
  return n;
}

/**
 * Remove column `c` from every row that has it, with one neighbouring separator. The last column stays. A line
 * left with one cell and no trailing pipe gets one (`a |`): `a` over `---` would be a heading, not a table.
 */
export function removeColumnChanges(m: TableModel, c: number): TextChange[] {
  if (m.delim.length <= 1 || c < 0) return [];
  const out: TextChange[] = [];
  m.lines.forEach((line, li) => {
    const cells = cellsOf(m, li);
    const cell = cells[c];
    if (!cell) return;
    const next = cells[c + 1];
    const prev = cells[c - 1];
    // One cell left on a line without a trailing pipe (`a | b`, `| a | b`), or a pipeless one-cell row: keep a pipe.
    const trailing = slice(m, cells[cells.length - 1]!.to, line.end).includes("|");
    const keepPipe =
      cells.length === 2
        ? !trailing
        : cells.length === 1 && pipesIn(slice(m, line.content, line.end)) === 0;
    if (next) {
      out.push({ from: cell.from, to: next.from, insert: "" });
      if (keepPipe) out.push({ from: next.to, to: next.to, insert: " |" });
    } else if (prev) {
      const pipe = prev.to + slice(m, prev.to, cell.from).indexOf("|");
      out.push({ from: keepPipe ? pipe + 1 : prev.to, to: cell.to, insert: "" });
    } else out.push({ from: cell.from, to: cell.to, insert: keepPipe ? "|" : "" });
  });
  return out;
}
