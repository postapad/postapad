// Top-level block structure of a note body that note embeds need (docs/FORMAT.md §6.6): which
// lines are paragraph text outside any list item or block quote, and the top-level headings
// (ATX and setext) with their level.
// Pure TypeScript: no DOM, Node or Electron APIs.

import type { ScannedLine } from "../content/scan";
import { lineTitleText } from "../content/title";

const QUOTE_LINE = /^ {0,3}>/;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const ATX_LEVEL = /^ {0,3}(#{1,6})(?:[ \t]|$)/;

/** A heading at the top level of a body. */
export interface TopHeading {
  /** Index of its first line. */
  readonly line: number;
  /** Index of its last line (the underline of a setext heading). */
  readonly last: number;
  /** 1 to 6. */
  readonly level: number;
  readonly setext: boolean;
}

/** Column width of the leading spaces and tabs of `s` (tab stops of 4). */
function indentWidth(s: string): number {
  let w = 0;
  for (const c of s) {
    if (c === " ") w++;
    else if (c === "\t") w += 4 - (w % 4);
    else break;
  }
  return w;
}

/**
 * Content offset (in columns) of the list item that starts a line: the indentation, the marker and
 * the spaces after it (one to four; else one).
 */
function listContentOffset(text: string): number {
  const indent = indentWidth(text);
  const m = /^[ \t]*([-+*]|\d{1,9}[.)])( *)/.exec(text);
  if (!m) return indent + 2;
  const gap = m[2]!.length;
  return indent + m[1]!.length + (gap >= 1 && gap <= 4 ? gap : 1);
}

/**
 * Classifies the lines of a scanned body. `paragraph[n]` is true when line `n` is paragraph text
 * at the top level: not a heading (ATX or setext), table row, list item, block quote line, a line
 * inside a list item or a lazy continuation line of a list item or block quote. `headings` are the
 * top-level headings in body order.
 */
export function topLevelBlocks(lines: readonly ScannedLine[]): {
  paragraph: boolean[];
  headings: TopHeading[];
  /** Lazy continuation lines of a list item or block quote paragraph. */
  lazy: boolean[];
} {
  const plain: boolean[] = lines.map(() => false);
  const heading: boolean[] = lines.map(() => false);
  const lazyLine: boolean[] = lines.map(() => false);
  let lazy = false;
  let listOffset = -1;
  for (let n = 0; n < lines.length; n++) {
    const l = lines[n]!;
    if (l.kind === "blank") {
      lazy = false;
      continue;
    }
    const w = indentWidth(l.text);
    if (l.kind !== "text") {
      lazy = false;
      if (listOffset >= 0 && w < listOffset) listOffset = -1;
      // A heading is at the top level unless it is quoted or inside a list item.
      if (l.kind === "heading" && listOffset < 0 && !QUOTE_LINE.test(l.text)) heading[n] = true;
      continue;
    }
    const content = l.inlineFrom < l.text.length;
    if (QUOTE_LINE.test(l.text)) {
      if (listOffset >= 0 && w < listOffset) listOffset = -1;
      lazy = content;
    } else if (l.listItem) {
      if (listOffset < 0 || w < listOffset) listOffset = listContentOffset(l.text);
      lazy = content;
    } else if (lazy) {
      // A lazy continuation line of a list item or block quote paragraph.
      lazyLine[n] = true;
    } else if (listOffset >= 0 && w >= listOffset) {
      lazy = true;
    } else {
      listOffset = -1;
      plain[n] = true;
    }
  }
  const paragraph = plain.slice();
  const headings: TopHeading[] = [];
  for (let n = 0; n < lines.length; n++) {
    if (heading[n]) {
      const level = ATX_LEVEL.exec(lines[n]!.text)?.[1]?.length;
      if (level !== undefined) headings.push({ line: n, last: n, level, setext: false });
      continue;
    }
    if (!plain[n]) continue;
    // A run of paragraph lines followed by a setext underline is one heading.
    let k = n;
    while (k + 1 < lines.length && plain[k + 1] && !SETEXT_UNDERLINE.test(lines[k + 1]!.text)) k++;
    const under = lines[k + 1];
    if (under !== undefined && under.kind !== "blank" && SETEXT_UNDERLINE.test(under.text)) {
      for (let j = n; j <= k + 1; j++) paragraph[j] = false;
      headings.push({
        line: n,
        last: k + 1,
        level: under.text.trimStart().startsWith("=") ? 1 : 2,
        setext: true,
      });
      n = k + 1;
    } else {
      n = k;
    }
  }
  return { paragraph, headings, lazy: lazyLine };
}

/**
 * The lines an attachment block embed may stand on (FORMAT.md §6.5): every line except a lazy continuation line of
 * a list item or block quote and a line of a top-level setext heading (its text lines and its underline).
 */
export function embedBlockLines(lines: readonly ScannedLine[]): boolean[] {
  const { headings, lazy } = topLevelBlocks(lines);
  const ok = lazy.map((l) => !l);
  for (const h of headings) if (h.setext) for (let n = h.line; n <= h.last; n++) ok[n] = false;
  return ok;
}

/**
 * The text of a heading as links and the outline name it: the inline markup removed, a setext heading's lines
 * joined by one space. This is the one rule for matching a heading anchor (FORMAT.md §6.3.4, §6.6).
 */
export function headingTitleText(lines: readonly ScannedLine[], h: TopHeading): string {
  const parts: string[] = [];
  const last = h.setext ? h.last - 1 : h.last;
  for (let i = h.line; i <= last; i++) {
    const t = lineTitleText(lines[i]!);
    if (t !== "") parts.push(t);
  }
  return parts.join(" ");
}
