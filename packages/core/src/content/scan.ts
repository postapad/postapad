// Block-level scan of a note body (docs/FORMAT.md §6): which lines are code, which
// lines carry a task list marker, where inline text starts on each line.
// Pure TypeScript: no DOM, Node or Electron APIs. Never changes text.

import { splitLines } from "../format/lines";

/** What a body line is, as far as labels, checkboxes and the title care. */
export type LineKind =
  | "blank"
  /** Fence delimiter line or a line inside a fenced code block. */
  | "fence"
  /** Line of an indented code block. */
  | "indented-code"
  | "heading"
  | "thematic-break"
  | "html"
  | "table"
  | "text";

export interface ScannedLine {
  /** Index in the body, 0-based. */
  readonly line: number;
  /** UTF-16 offset of the line start in the body. */
  readonly start: number;
  /** Line content without the line ending. */
  readonly text: string;
  readonly kind: LineKind;
  /** Index in `text` where the inline content starts (after quote, list and task markers). */
  readonly inlineFrom: number;
  /** True when the line starts a list item (one or more list markers were consumed). */
  readonly listItem: boolean;
  /** Task marker `[ ]` / `[x]` of a list item: index of `[` in `text`, else -1. */
  readonly taskFrom: number;
}

const THEMATIC = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const ATX = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const LIST_MARKER = /^(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$)/;
const TASK_MARKER = /^\[[ xX]\](?=[ \t]|$)/;
const BLOCK_TAGS =
  /^ {0,3}<\/?(?:address|article|aside|blockquote|body|center|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|nav|ol|optgroup|option|p|section|summary|table|tbody|td|tfoot|th|thead|title|tr|ul|script|pre|style)(?:[ \t/>]|$)/i;
const SINGLE_TAG = /^ {0,3}<\/?[A-Za-z][A-Za-z0-9-]*(?:[ \t][^<>]*)?\/?>[ \t]*$/;

/** Index after a delimiter row cell `:?-+:?[ \t]*` starting at `i`, or -1. */
function tableCell(s: string, i: number): number {
  if (s[i] === ":") i++;
  const dashes = i;
  while (s[i] === "-") i++;
  if (i === dashes) return -1;
  if (s[i] === ":") i++;
  while (s[i] === " " || s[i] === "\t") i++;
  return i;
}

/**
 * A table delimiter row: `^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$` with at
 * most three spaces of indentation (four or more columns make it indented code, not a row, and a tab
 * there always reaches column four). Scanned by hand: the regular expression is quadratic on a long
 * run of trailing spaces.
 */
export function isTableDelimiter(s: string): boolean {
  let i = 0;
  while (s[i] === " ") i++;
  if (i > 3 || s[i] === "\t") return false;
  if (s[i] === "|") i++;
  while (s[i] === " " || s[i] === "\t") i++;
  i = tableCell(s, i);
  if (i === -1) return false;
  for (;;) {
    if (s[i] !== "|") return i === s.length;
    i++;
    while (s[i] === " " || s[i] === "\t") i++;
    if (i === s.length) return true;
    i = tableCell(s, i);
    if (i === -1) return false;
  }
}

/**
 * Number of cells of a table row (GFM): pipes not escaped with a backslash separate cells, and a
 * leading or trailing pipe adds none.
 */
export function tableCellCount(s: string): number {
  let count = 0;
  let first = true;
  let content = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "|") {
      if (!first || content) count++;
      first = false;
      content = false;
    } else if (c !== " " && c !== "\t") {
      content = true;
      if (c === "\\") i++;
    }
  }
  return content ? count + 1 : count;
}

/** A setext heading underline of `-` (it wins over a one-column delimiter row such as `---`). */
const SETEXT_DASHES = /^ {0,3}-+[ \t]*$/;

/**
 * Whether `header` followed by `delimiter` opens a GFM table (both without their block quote
 * markers; `header` also without its indentation): the header has a pipe, the delimiter row is one
 * (not a setext underline), has a pipe or follows a header that starts with one, and both have
 * the same number of cells. The full-mode editor uses the same rule.
 */
export function isTableStart(header: string, delimiter: string): boolean {
  return (
    header.includes("|") &&
    isTableDelimiter(delimiter) &&
    delimiter.includes("-") &&
    !SETEXT_DASHES.test(delimiter) &&
    (delimiter.includes("|") || header.trim().startsWith("|")) &&
    tableCellCount(delimiter) === tableCellCount(header)
  );
}

/** `s` without the list markers at its start (each with the spaces and tabs after it). */
function stripListMarkers(s: string): string {
  let rest = s;
  for (;;) {
    const ind = leadingIndent(rest);
    const m = LIST_MARKER.exec(rest.slice(ind.length));
    if (!m) return rest;
    rest = rest.slice(ind.length + m[0].length).replace(/^[ \t]+/, "");
  }
}

/** Number of block quote markers at the start of `s` (as `stripQuote` removes them). */
function quoteDepth(s: string): number {
  let depth = 0;
  let rest = s;
  for (;;) {
    const ind = leadingIndent(rest);
    if (ind.width <= 3 && rest[ind.length] === ">") {
      rest = rest.slice(ind.length + 1);
      if (rest.startsWith(" ")) rest = rest.slice(1);
      depth++;
    } else return depth;
  }
}

/** Column width of the leading whitespace of `s` (tab stops of 4) and its length. */
function leadingIndent(s: string): { width: number; length: number } {
  let width = 0;
  let i = 0;
  for (; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x20) width++;
    else if (c === 0x09) width += 4 - (width % 4);
    else break;
  }
  return { width, length: i };
}

function isBlank(s: string): boolean {
  return /^[ \t]*$/.test(s);
}

/** Consumes block quote markers, list markers and a task marker at the start of `s`. */
function consumePrefix(s: string): { inlineFrom: number; listItem: boolean; taskFrom: number } {
  let i = 0;
  let listItem = false;
  let taskFrom = -1;
  for (;;) {
    const ind = leadingIndent(s.slice(i));
    const j = i + ind.length;
    if (s[j] === ">") {
      i = j + 1;
      if (s[i] === " ") i++;
      continue;
    }
    const m = LIST_MARKER.exec(s.slice(j));
    if (m) {
      i = j + m[0].length;
      while (s[i] === " " || s[i] === "\t") i++;
      listItem = true;
      continue;
    }
    i = j;
    break;
  }
  if (listItem) {
    const t = TASK_MARKER.exec(s.slice(i));
    if (t) {
      taskFrom = i;
      i += 3;
      while (s[i] === " " || s[i] === "\t") i++;
    }
  }
  return { inlineFrom: i, listItem, taskFrom };
}

/** Strips block quote markers; returns the rest of the line. */
function stripQuote(s: string): string {
  let rest = s;
  for (;;) {
    const ind = leadingIndent(rest);
    if (ind.width <= 3 && rest[ind.length] === ">") {
      rest = rest.slice(ind.length + 1);
      if (rest.startsWith(" ")) rest = rest.slice(1);
    } else return rest;
  }
}

/**
 * Classifies every line of `body`. Fenced code runs to the end of the body when
 * unclosed (round-trip corpus: unclosed fences). Indented code is recognised only after a
 * blank line outside a list, so list continuations are not mistaken for code.
 */
export function scanBody(body: string): ScannedLine[] {
  const raw = splitLines(body);
  const out: ScannedLine[] = [];
  let fence: { char: string; length: number } | null = null;
  let listOpen = false;
  let prevBlank = true;
  let inIndentedCode = false;
  let htmlUntil: "blank" | "comment" | null = null;
  /** Quote depth of the open table, or -1 when no table is open. */
  let tableDepth = -1;

  for (let n = 0; n < raw.length; n++) {
    const { start, text } = raw[n]!;
    const push = (kind: LineKind, extra?: Partial<ScannedLine>): void => {
      out.push({
        line: n,
        start,
        text,
        kind,
        inlineFrom: 0,
        listItem: false,
        taskFrom: -1,
        ...extra,
      });
    };

    if (fence) {
      push("fence");
      const rest = stripQuote(text);
      const ind = leadingIndent(rest);
      const body2 = rest.slice(ind.length);
      const m = /^(`{3,}|~{3,})[ \t]*$/.exec(body2);
      if (m && m[1]!.startsWith(fence.char) && m[1]!.length >= fence.length) fence = null;
      prevBlank = false;
      continue;
    }

    if (isBlank(text)) {
      push("blank");
      if (htmlUntil === "blank") htmlUntil = null;
      tableDepth = -1;
      prevBlank = true;
      continue;
    }

    if (htmlUntil === "comment") {
      push("html");
      if (text.includes("-->")) htmlUntil = null;
      prevBlank = false;
      continue;
    }
    if (htmlUntil === "blank") {
      push("html");
      prevBlank = false;
      continue;
    }

    // An open table takes the next line as a row unless that line starts another block (GFM):
    // every block start below ends it, a row continues it.
    const openTable = tableDepth;
    tableDepth = -1;

    const ind = leadingIndent(text);
    if (inIndentedCode && ind.width >= 4) {
      push("indented-code");
      prevBlank = false;
      continue;
    }
    inIndentedCode = false;
    if (ind.width >= 4 && prevBlank && !listOpen) {
      inIndentedCode = true;
      push("indented-code");
      prevBlank = false;
      continue;
    }
    if (ind.width === 0 || (ind.width < 2 && !LIST_MARKER.test(text.slice(ind.length)))) {
      if (!LIST_MARKER.test(text.slice(ind.length))) listOpen = false;
    }

    const quoted = stripQuote(text);
    const qInd = leadingIndent(quoted);
    const inner = quoted.slice(qInd.length);
    // After a table (not a paragraph), four columns of indentation start indented code.
    if (openTable !== -1 && qInd.width >= 4 && !listOpen) {
      if (quoted === text) inIndentedCode = true;
      push("indented-code");
      prevBlank = false;
      continue;
    }

    // Fence opening (inside a list any indentation is allowed).
    const fm = /^(`{3,}|~{3,})(.*)$/.exec(inner);
    if (fm && (qInd.width <= 3 || listOpen) && !(fm[1]!.startsWith("`") && fm[2]!.includes("`"))) {
      fence = { char: fm[1]![0]!, length: fm[1]!.length };
      push("fence");
      prevBlank = false;
      continue;
    }
    // A fence can also open after a list marker (`- ```).
    const pre = consumePrefix(text);
    if (pre.listItem) {
      const afterMarker = text.slice(pre.inlineFrom);
      const lm = /^(`{3,}|~{3,})(.*)$/.exec(afterMarker);
      if (lm && !(lm[1]!.startsWith("`") && lm[2]!.includes("`"))) {
        fence = { char: lm[1]![0]!, length: lm[1]!.length };
        listOpen = true;
        push("fence");
        prevBlank = false;
        continue;
      }
    }

    if (THEMATIC.test(inner)) {
      // `- - -` / `* * *` are thematic breaks, not list items.
      push("thematic-break");
      prevBlank = false;
      continue;
    }

    // HTML block (types 1-2 and 6-7 of CommonMark, simplified): not for titles or labels' sake.
    if (/^ {0,3}<!--/.test(inner)) {
      push("html");
      htmlUntil = inner.includes("-->") ? null : "comment";
      prevBlank = false;
      continue;
    }
    if (
      /^ {0,3}<[?!]/.test(inner) ||
      BLOCK_TAGS.test(inner) ||
      ((prevBlank || openTable !== -1) && SINGLE_TAG.test(inner))
    ) {
      push("html");
      htmlUntil = "blank";
      prevBlank = false;
      continue;
    }

    if (ATX.test(inner)) {
      push("heading", {
        inlineFrom: text.length - inner.length + /^ {0,3}#{1,6}[ \t]*/.exec(inner)![0].length,
      });
      prevBlank = false;
      continue;
    }

    // Tables (GFM): a header line followed by a delimiter row with as many cells, then rows until
    // a blank line, a line of another quote depth or the start of another block (a list item here;
    // headings, fences, HTML and thematic breaks above).
    const depth = quoteDepth(text);
    if (openTable !== -1 && depth === openTable && !LIST_MARKER.test(inner)) {
      tableDepth = depth;
      push("table");
      prevBlank = false;
      continue;
    }
    // The delimiter row is in the same block quote (a table has no lazy lines). A table can start a
    // list item: its cells are counted without the list markers.
    const next = raw[n + 1]?.text;
    const header = stripListMarkers(inner);
    if (
      next !== undefined &&
      quoteDepth(next) === depth &&
      isTableStart(header, stripQuote(next))
    ) {
      if (header !== inner) listOpen = true;
      tableDepth = depth;
      push("table");
      prevBlank = false;
      continue;
    }

    const p = consumePrefix(text);
    if (p.listItem) listOpen = true;
    push("text", { inlineFrom: p.inlineFrom, listItem: p.listItem, taskFrom: p.taskFrom });
    prevBlank = false;
  }
  return out;
}
