// GFM tables for the editor's Markdown parser, read by the same rules as the note format's own scan (core
// `isTableStart`, FORMAT.md §6), so a table in Formatted or rich text mode spans exactly the lines GitHub and the
// labels, checkboxes and title treat as one. The stock @lezer/markdown table (MIT) is a paragraph that also takes:
// a delimiter row indented by four columns or a tab, lines after the table that start a list item (`2.`, `-`),
// a thematic break (`---`), indented code, an HTML tag or a lazy line outside the table's quote; and it loses the
// whole table to a setext heading when `-` or `===` is typed on the line under it. Rows, cells and node names are the stock ones.
// DOM-free.
import type {
  BlockContext,
  Element,
  LeafBlock,
  LeafBlockParser,
  Line,
  MarkdownConfig,
} from "@lezer/markdown";
import { tags } from "@lezer/highlight";
import { isTableStart } from "@postapad/core";

const LIST_MARKER = /^(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$)/;
const SINGLE_TAG = /^<\/?[A-Za-z][A-Za-z0-9-]*(?:[ \t][^<>]*)?\/?>[ \t]*$/;
const THEMATIC = /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/;

/** Cells of one row (pipes escaped with a backslash do not split), pushed as elements onto `elts`. */
function parseRow(
  cx: BlockContext,
  line: string,
  startI: number,
  elts: Element[],
  offset: number,
): void {
  let cellStart = -1;
  let cellEnd = -1;
  let esc = false;
  const parseCell = () => {
    elts.push(
      cx.elt(
        "TableCell",
        offset + cellStart,
        offset + cellEnd,
        cx.parser.parseInline(line.slice(cellStart, cellEnd), offset + cellStart),
      ),
    );
  };
  for (let i = startI; i < line.length; i++) {
    const next = line.charCodeAt(i);
    if (next === 124 /* | */ && !esc) {
      if (cellStart > -1) parseCell();
      elts.push(cx.elt("TableDelimiter", i + offset, i + offset + 1));
      cellStart = cellEnd = -1;
    } else if (esc || (next !== 32 && next !== 9)) {
      if (cellStart < 0) cellStart = i;
      cellEnd = i + 1;
    }
    esc = !esc && next === 92; /* \ */
  }
  if (cellStart > -1) parseCell();
}

function hasPipe(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 124) return true;
    if (c === 92) i++;
  }
  return false;
}

/**
 * The line belongs to the table's container and is not indented code (four columns past the container). A lazy
 * line (fewer `>` markers than the block quotes around the table) does not: a table has no lazy continuation.
 */
function inTable(cx: BlockContext, line: Line): boolean {
  let quotes = 0;
  for (let d = 0; d < cx.depth; d++) if (cx.parentType(d).name === "Blockquote") quotes++;
  return quoteCount(line.text) >= quotes && line.indent - line.baseIndent < 4;
}

class TableParser implements LeafBlockParser {
  /** null: the delimiter row is next; false: not a table; else the header, delimiter and rows so far. */
  private rows: Element[] | false | null = null;

  nextLine(cx: BlockContext, line: Line, leaf: LeafBlock): boolean {
    const text = line.text.slice(line.pos);
    if (this.rows === null) {
      this.rows = false;
      if (inTable(cx, line) && isTableStart(leaf.content, text)) {
        const header: Element[] = [];
        parseRow(cx, leaf.content, 0, header, leaf.start);
        this.rows = [
          cx.elt("TableHeader", leaf.start, leaf.start + leaf.content.length, header),
          cx.elt("TableDelimiter", cx.lineStart + line.pos, cx.lineStart + line.text.length),
        ];
        // From here on this block is a table: no setext underline can turn it into a heading.
        leaf.parsers.splice(0, leaf.parsers.length, this);
      }
      return false;
    }
    if (this.rows === false) return false;
    // A line that starts another block ends the table without being consumed; it is then parsed afresh.
    if (
      !inTable(cx, line) ||
      LIST_MARKER.test(text) ||
      THEMATIC.test(text) ||
      SINGLE_TAG.test(text)
    ) {
      this.finish(cx, leaf);
      return true;
    }
    const cells: Element[] = [];
    parseRow(cx, line.text, line.pos, cells, cx.lineStart);
    this.rows.push(
      cx.elt("TableRow", cx.lineStart + line.pos, cx.lineStart + line.text.length, cells),
    );
    return false;
  }

  finish(cx: BlockContext, leaf: LeafBlock): boolean {
    if (!this.rows) return false;
    cx.addLeafElement(
      leaf,
      cx.elt("Table", leaf.start, leaf.start + leaf.content.length, this.rows),
    );
    return true;
  }
}

/** GFM tables (replaces @lezer/markdown's `Table` in the GFM set). */
export const GfmTable: MarkdownConfig = {
  defineNodes: [
    { name: "Table", block: true },
    { name: "TableHeader", style: { "TableHeader/...": tags.heading } },
    "TableRow",
    { name: "TableCell", style: tags.content },
    { name: "TableDelimiter", style: tags.processingInstruction },
  ],
  parseBlock: [
    {
      name: "Table",
      leaf: (_cx, leaf) => (hasPipe(leaf.content) ? new TableParser() : null),
      endLeaf(cx, line, leaf) {
        if (
          leaf.parsers.some((p) => p instanceof TableParser) ||
          !hasPipe(line.text.slice(line.basePos))
        )
          return false;
        const next = cx.peekLine();
        return isTableStart(line.text.slice(line.pos), next.slice(quotePrefix(next)));
      },
      before: "SetextHeading",
    },
  ],
};

/** Length of the block quote markers (`>` and one following space) at the start of `s`. */
function quotePrefix(s: string): number {
  let at = 0;
  for (;;) {
    const m = /^ {0,3}> ?/.exec(s.slice(at));
    if (!m) return at;
    at += m[0].length;
  }
}

/** Number of block quote markers at the start of `s`. */
function quoteCount(s: string): number {
  let n = 0;
  let at = 0;
  for (;;) {
    const m = /^ {0,3}> ?/.exec(s.slice(at));
    if (!m) return n;
    at += m[0].length;
    n++;
  }
}
