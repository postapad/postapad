// Markdown formatting commands (toolbar, shortcuts, menu, command palette). Pure functions over (text, selection):
// DOM-free and editor-free, so they are unit-testable and every editor applies the result as ONE undoable edit.
//
//   * Inline kinds toggle a delimiter pair: **bold**, *italic*, ~~strike~~, `code`. Inside an existing span of
//     that kind it unwraps; an empty caret inside a word wraps the word; an empty caret elsewhere inserts an
//     empty pair with the caret in the middle. Multi-line selection: per line.
//   * Line kinds toggle a prefix on every selected line: "## " heading, "- " bullet, "1. " numbered,
//     "- [ ] " task, "> " quote. "check" flips [ ] <-> [x].
//   * Fenced-code lines (and any line declared locked via setLockedLines) are never touched.
// The text uses "\n" between lines (the editor's line view; the editor maps line endings back, see doc-text.ts).
// Span detection is a light CommonMark approximation, enough to decide toggling and the toolbar pressed state.
// Rendering comes from @lezer/markdown (live-preview.ts), not from this file.

import {
  applyChanges,
  findCheckboxes,
  parseNote,
  toggleCheckboxChanges,
  type TextChange,
} from "@postapad/core";
import { fenceCloseEdit } from "./fences";

/** Quote markers at the start of a line (up to 3 spaces of indent, each `>` with one optional blank). */
const QUOTE_PREFIX = /^ {0,3}(?:>[ \t]?)+/;

/** Quote depth and the text after the quote markers. */
function unquote(line: string): { depth: number; rest: string; len: number } {
  const m = QUOTE_PREFIX.exec(line);
  if (!m) return { depth: 0, rest: line, len: 0 };
  return {
    depth: (m[0].match(/>/g) ?? []).length,
    rest: line.slice(m[0].length),
    len: m[0].length,
  };
}

/**
 * true for every line inside a fenced code block (fence lines included). A fence inside a quote ("> ```")
 * counts; it ends where the quote does.
 */
function fenceMask(lines: readonly string[]): boolean[] {
  const out: boolean[] = [];
  let fence: { ch: string; len: number; depth: number } | null = null;
  for (const l of lines) {
    const q = unquote(l);
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(q.rest);
    const run = m?.[1];
    if (fence && q.depth < fence.depth) fence = null;
    if (!fence) {
      if (run) fence = { ch: run.charAt(0), len: run.length, depth: q.depth };
      out.push(!!run);
    } else {
      out.push(true);
      if (
        run &&
        run.startsWith(fence.ch) &&
        run.length >= fence.len &&
        /^ {0,3}(`+|~+)\s*$/.test(q.rest)
      )
        fence = null;
    }
  }
  return out;
}

type LockedLinesFn = (text: string, lines: readonly string[]) => number[];
let extraLocked: LockedLinesFn = () => [];
/** App hook: extra line indices the commands must not change (e.g. generated blocks). Default: none. */
export function setLockedLines(fn: LockedLinesFn): void {
  extraLocked = fn;
}

export type InlineFormat = "bold" | "italic" | "strike" | "code";
export type LineFormat = "heading" | "bullet" | "numbered" | "task" | "quote";
/**
 * "check" flips the boxes of the selected task items ([ ] <-> [x]); "link" makes the selection a Markdown link or
 * unwraps the link at the caret (linkEdit); the other kinds toggle a format.
 */
export type FormatKind = InlineFormat | LineFormat | "check" | "link";

export const INLINE_FORMATS: readonly InlineFormat[] = ["bold", "italic", "strike", "code"];
export const LINE_FORMATS: readonly LineFormat[] = [
  "heading",
  "bullet",
  "numbered",
  "task",
  "quote",
];
export const FORMAT_KINDS: readonly FormatKind[] = [
  ...INLINE_FORMATS,
  ...LINE_FORMATS,
  "check",
  "link",
];

export interface Sel {
  from: number;
  to: number;
}

/** Replace [from, to) with `insert`, then select [selFrom, selTo) (offsets in the new text). */
export interface FormatEdit {
  from: number;
  to: number;
  insert: string;
  selFrom: number;
  selTo: number;
}

const DELIM: Record<Exclude<InlineFormat, "code">, string> = {
  bold: "**",
  italic: "*",
  strike: "~~",
};

/** An inline span on one line: [from, to) includes the delimiters (`open` / `close` characters long). */
export interface Span {
  kind: InlineFormat;
  from: number;
  to: number;
  open: number;
  close: number;
}

const ch = (s: string, i: number): string => s.charAt(i); // "" out of range (strict-index safe)

/** Inline spans of one line (offsets within the line). */
export function inlineSpans(line: string): Span[] {
  const spans: Span[] = [];
  // 1. Code spans: a backtick run closed by a run of the same length (CommonMark).
  const masked = line.split("");
  let i = 0;
  while (i < line.length) {
    if (ch(line, i) !== "`") {
      i++;
      continue;
    }
    let n = 0;
    while (ch(line, i + n) === "`") n++;
    let j = i + n;
    let close = -1;
    while (j < line.length) {
      if (ch(line, j) !== "`") {
        j++;
        continue;
      }
      let m = 0;
      while (ch(line, j + m) === "`") m++;
      if (m === n) {
        close = j;
        break;
      }
      j += m;
    }
    if (close < 0) {
      i += n;
      continue;
    }
    spans.push({ kind: "code", from: i, to: close + n, open: n, close: n });
    for (let k = i; k < close + n; k++) masked[k] = "\0";
    i = close + n;
  }
  // 2. Delimiter spans outside code spans. Matched delimiters are masked so ** is not re-read as two *.
  const scan = (re: RegExp, kind: InlineFormat, len: number) => {
    const s = masked.join("");
    for (const m of s.matchAll(re)) {
      const from = m.index;
      const to = from + m[0].length;
      spans.push({ kind, from, to, open: len, close: len });
      for (let k = 0; k < len; k++) masked[from + k] = masked[to - 1 - k] = "\0";
    }
  };
  scan(/~~(?=[^\s~])(?:[^\0]*?[^\s~\0])?~~/g, "strike", 2);
  scan(/(\*\*|__)(?=[^\s*_\0])(?:[^\0]*?[^\s\0])??\1/g, "bold", 2);
  // CommonMark: "*" may emphasize inside a word (also next to Hangul), "_" may not.
  scan(
    /(?<!\*)\*(?=[^\s*\0])(?:[^*\0]*?[^\s*\0])?\*(?!\*)|(?<![_\p{L}\p{N}])_(?=[^\s_\0])(?:[^_\0]*?[^\s_\0])?_(?![_\p{L}\p{N}])/gu,
    "italic",
    1,
  );
  return spans.sort((a, b) => a.from - b.from || b.to - a.to);
}

class LineInfo {
  readonly lines: string[];
  readonly starts: number[] = [];
  /** Lines the commands never change (fenced code + app-declared lines). */
  readonly locked: boolean[];

  constructor(text: string) {
    this.lines = text.split("\n");
    let off = 0;
    for (const l of this.lines) {
      this.starts.push(off);
      off += l.length + 1;
    }
    this.locked = fenceMask(this.lines);
    try {
      for (const l of extraLocked(text, this.lines)) this.locked[l] = true;
    } catch {
      /* a failing hook must never block formatting: fences are enough */
    }
  }

  line(i: number): string {
    return this.lines[i] ?? "";
  }
  start(i: number): number {
    return this.starts[i] ?? 0;
  }
  isLocked(i: number): boolean {
    return this.locked[i] === true;
  }
  lineOf(pos: number): number {
    let lo = 0;
    let hi = this.starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.start(mid) <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
  /** Selected lines [first, last]; a selection ending at a line start does not include that line. */
  selLines(sel: Sel): [number, number] {
    const a = this.lineOf(sel.from);
    let b = this.lineOf(sel.to);
    if (b > a && this.start(b) === sel.to) b--;
    return [a, b];
  }
}

const WORD = /[\p{L}\p{N}\p{M}_'’-]/u;

/** Map a position through the removal of [at, at + len). */
const mapRemove = (pos: number, at: number, len: number) =>
  pos <= at ? pos : pos - Math.min(len, pos - at);

interface LineResult {
  line: string;
  a: number;
  b: number;
  changed: boolean;
}

/** Toggle an inline kind on `line` for the selection [a, b] (line offsets). */
function toggleInlineOnLine(
  line: string,
  a: number,
  b: number,
  kind: InlineFormat,
  forceWrap: boolean | null,
): LineResult {
  const spans = inlineSpans(line).filter((s) => s.kind === kind);
  const inside = spans.find((s) => s.from <= a && b <= s.to);
  if (inside && forceWrap !== true) {
    const closeAt = inside.to - inside.close;
    const out =
      line.slice(0, inside.from) +
      line.slice(inside.from + inside.open, closeAt) +
      line.slice(inside.to);
    const map = (p: number) =>
      mapRemove(mapRemove(p, closeAt, inside.close), inside.from, inside.open);
    return { line: out, a: map(a), b: map(b), changed: true };
  }
  if (forceWrap === false) return { line, a, b, changed: false };
  if (a === b) {
    let s = a;
    let e = a;
    while (s > 0 && WORD.test(ch(line, s - 1))) s--;
    while (e < line.length && WORD.test(ch(line, e))) e++;
    if (s < a && a < e) return wrap(line, s, e, a, a, kind);
    const d = kind === "code" ? "`" : DELIM[kind];
    return {
      line: line.slice(0, a) + d + d + line.slice(a),
      a: a + d.length,
      b: a + d.length,
      changed: true,
    };
  }
  // Delimiters must hug the text: leave surrounding whitespace outside.
  let s = a;
  let e = b;
  while (s < e && /\s/.test(ch(line, s))) s++;
  while (e > s && /\s/.test(ch(line, e - 1))) e--;
  if (s === e) return { line, a, b, changed: false };
  return wrap(line, s, e, s, e, kind);
}

function wrap(
  line: string,
  s: number,
  e: number,
  selA: number,
  selB: number,
  kind: InlineFormat,
): LineResult {
  // Same-kind spans fully inside the range are merged into the new one (their delimiters dropped).
  let inner = line.slice(s, e);
  let shiftA = selA - s;
  let shiftB = selB - s;
  const nested = inlineSpans(inner)
    .filter((x) => x.kind === kind)
    .sort((x, y) => y.from - x.from);
  for (const x of nested) {
    const closeAt = x.to - x.close;
    inner = inner.slice(0, x.from) + inner.slice(x.from + x.open, closeAt) + inner.slice(x.to);
    shiftA = mapRemove(mapRemove(shiftA, closeAt, x.close), x.from, x.open);
    shiftB = mapRemove(mapRemove(shiftB, closeAt, x.close), x.from, x.open);
  }
  let open: string;
  let close: string;
  if (kind === "code") {
    // A backtick run longer than any inside; pad with a space when the content has backticks.
    let longest = 0;
    for (const m of inner.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
    const ticks = "`".repeat(longest + 1);
    const pad = longest > 0 ? " " : "";
    open = ticks + pad;
    close = pad + ticks;
  } else open = close = DELIM[kind];
  const out = line.slice(0, s) + open + inner + close + line.slice(e);
  return { line: out, a: s + open.length + shiftA, b: s + open.length + shiftB, changed: true };
}

const PREFIX_RE =
  /^( {0,3})(#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+\[[ xX]\][ \t]+|[-*+][ \t]+|\d{1,9}[.)][ \t]+)?/;

function prefixKind(p: string | undefined): LineFormat | null {
  if (!p) return null;
  const c = p.charAt(0);
  if (c === "#") return "heading";
  if (c === ">") return "quote";
  if (/^\d/.test(p)) return "numbered";
  return /\[[ xX]\]/.test(p) ? "task" : "bullet";
}

/** A list item line: indent, bullet ("-", "*", "+") or number + delimiter, spacing, optional task box. */
const LIST_ITEM_RE = /^([ \t]*)(?:([-*+])|(\d{1,9})([.)]))([ \t]+)(\[[ xX]\][ \t]+)?/;

/** What a check writes next to the box (docs/FORMAT.md 6.4). */
export interface CheckStamp {
  /** The time to write when checking; null: only the state is written. Unchecking removes a stamp either way. */
  readonly at: string | null;
  /** The defined label names, used to verify that no label changes. */
  readonly labelNames: readonly string[];
  /** When the task is done, the base of a `when done` recurrence (FORMAT.md 6.8), also when `at` is null; absent: `at`. */
  readonly doneAt?: string | null;
}

/** Flip [ ] <-> [x] on the task items among `lines`: all checked -> uncheck all, otherwise check all. */
function toggleChecks(
  text: string,
  info: LineInfo,
  lines: number[],
  sel: Sel,
  stamp: CheckStamp,
): FormatEdit | null {
  const boxes: number[] = [];
  for (const l of lines) {
    const m = LIST_ITEM_RE.exec(info.line(l));
    if (m?.[6]) boxes.push(info.start(l) + m[0].lastIndexOf("[") + 1);
  }
  if (boxes.length === 0) return null;
  const allChecked = boxes.every((p) => text.charAt(p) !== " ");
  const body = parseNote(text).source.body;
  const start = text.length - body.length;
  const items = findCheckboxes(body);
  const changes: TextChange[] = [];
  for (const p of boxes) {
    if ((text.charAt(p) !== " ") !== allChecked) continue; // already in the wanted state
    const index = items.findIndex((i) => i.offset === p - start);
    const own =
      index < 0
        ? [{ from: p - start, to: p - start + 1, insert: allChecked ? " " : "x" }]
        : toggleCheckboxChanges(body, index, stamp.at, stamp.labelNames, stamp.doneAt);
    for (const c of own) changes.push({ from: c.from + start, to: c.to + start, insert: c.insert });
  }
  const first = changes[0];
  const last = changes[changes.length - 1];
  if (!first || !last) return null;
  // One replacement from the first to the last change; the selection moves with the text before it.
  const span = applyChanges(
    text.slice(first.from, last.to),
    changes.map((c) => ({ ...c, from: c.from - first.from, to: c.to - first.from })),
  );
  const map = (pos: number): number => {
    let p = pos;
    for (const c of changes)
      if (c.to <= pos && c.from < pos) p += c.insert.length - (c.to - c.from);
    return p;
  };
  return {
    from: first.from,
    to: last.to,
    insert: span,
    selFrom: map(sel.from),
    selTo: map(sel.to),
  };
}

/** Minimal single replacement turning `before` (= text[from, from + before.length)) into `after`. */
export function minimalEdit(
  from: number,
  before: string,
  after: string,
  selFrom: number,
  selTo: number,
): FormatEdit | null {
  if (before === after) return null;
  let p = 0;
  while (p < before.length && p < after.length && before.charAt(p) === after.charAt(p)) p++;
  let q = 0;
  while (
    q < before.length - p &&
    q < after.length - p &&
    before.charAt(before.length - 1 - q) === after.charAt(after.length - 1 - q)
  )
    q++;
  return {
    from: from + p,
    to: from + before.length - q,
    insert: after.slice(p, after.length - q),
    selFrom,
    selTo,
  };
}

const clampSel = (text: string, sel: Sel): Sel => {
  const from = Math.max(0, Math.min(sel.from, sel.to, text.length));
  const to = Math.max(from, Math.min(text.length, Math.max(sel.from, sel.to)));
  return { from, to };
};

/**
 * The edit for `kind` on `text` with selection `sel`, or null when nothing changes (e.g. the selection is
 * inside fenced code).
 */
export function applyFormat(
  text: string,
  sel: Sel,
  kind: FormatKind,
  stamp: CheckStamp = { at: null, labelNames: [] },
): FormatEdit | null {
  const { from, to } = clampSel(text, sel);
  const info = new LineInfo(text);
  const [first, last] = info.selLines({ from, to });
  const editable: number[] = [];
  for (let l = first; l <= last; l++) if (!info.isLocked(l)) editable.push(l);
  if (editable.length === 0) return null;
  if (kind === "check") return toggleChecks(text, info, editable, { from, to }, stamp);
  if (kind === "link") return linkEdit(text, { from, to });

  const regionFrom = info.start(first);
  const regionTo = info.start(last) + info.line(last).length;
  const out = info.lines.slice(first, last + 1);
  const setOut = (l: number, s: string) => (out[l - first] = s);
  // Selection mapped line by line: [lineIndex, column] for both ends.
  const la = info.lineOf(from);
  const lb = info.lineOf(to);
  let selA = { l: la, c: from - info.start(la) };
  let selB = { l: lb, c: to - info.start(lb) };

  if ((INLINE_FORMATS as readonly string[]).includes(kind)) {
    const k = kind as InlineFormat;
    const parts = editable.map((l) => {
      const line = info.line(l);
      // Quote markers are never part of the formatted text: the range starts after them.
      const q = unquote(line).len;
      const a = Math.max(q, l === selA.l ? selA.c : 0);
      const b = Math.max(q, l === selB.l ? selB.c : line.length);
      return { l, a, b };
    });
    // Multi-line: unwrap only when every non-blank part already has the format; otherwise wrap them all.
    const multi = parts.length > 1 || first !== last;
    const nonBlank = parts.filter((p) => info.line(p.l).slice(p.a, p.b).trim() !== "");
    let force: boolean | null = null;
    if (multi) {
      const all =
        nonBlank.length > 0 &&
        nonBlank.every((p) =>
          inlineSpans(info.line(p.l)).some((s) => s.kind === k && s.from <= p.a && p.b <= s.to),
        );
      force = !all;
    }
    const a0 = selA;
    const b0 = selB;
    for (const p of multi ? nonBlank : parts) {
      const r = toggleInlineOnLine(info.line(p.l), p.a, p.b, k, force);
      if (!r.changed) continue;
      setOut(p.l, r.line);
      // The part bounds are the selection ends on the first / last line, so r.a / r.b are the mapped ends.
      if (p.l === a0.l) selA = { l: p.l, c: r.a };
      if (p.l === b0.l) selB = { l: p.l, c: r.b };
    }
  } else {
    const k = kind as LineFormat;
    const lines = editable.filter((l) => info.line(l).trim() !== "" || editable.length === 1);
    const all = lines.every((l) => prefixKind(PREFIX_RE.exec(info.line(l))?.[2]) === k);
    let n = 1;
    for (const l of lines) {
      const line = info.line(l);
      const m = PREFIX_RE.exec(line);
      const indent = m?.[1] ?? "";
      const oldLen = m?.[0].length ?? 0;
      let prefix = "";
      if (!all)
        prefix =
          k === "heading"
            ? "## "
            : k === "bullet"
              ? "- "
              : k === "task"
                ? "- [ ] "
                : k === "quote"
                  ? "> "
                  : `${n++}. `;
      // Keep the indentation of list items; headings start at the margin.
      const lead = k === "heading" && !all ? "" : indent;
      const next = lead + prefix + line.slice(oldLen);
      setOut(l, next);
      const delta = next.length - line.length;
      const mapCol = (c: number) =>
        c <= oldLen
          ? Math.min(next.length, lead.length + prefix.length + Math.max(0, c - oldLen))
          : c + delta;
      if (l === selA.l) selA = { l, c: mapCol(selA.c) };
      if (l === selB.l) selB = { l, c: mapCol(selB.c) };
    }
  }

  const after = out.join("\n");
  const before = text.slice(regionFrom, regionTo);
  if (after === before) return null;
  const startOf = (l: number) => {
    let off = regionFrom;
    for (let i = first; i < l; i++) off += (out[i - first] ?? "").length + 1;
    return off;
  };
  return minimalEdit(regionFrom, before, after, startOf(selA.l) + selA.c, startOf(selB.l) + selB.c);
}

/**
 * Enter on a list item (plain Enter only): continue the list on the next line ("- " / "2. ", a task box comes
 * back unchecked) and renumber the numbered items that follow. Enter on an item with no content ends the list
 * instead: the marker is removed and no line is added. "> " / "| " quote lines continue the same way.
 * Enter at the end of a line opening a code fence that has no closing fence closes it (fences.ts).
 * Returns null when Enter should just insert a newline (not a list line, caret inside the marker, a multi-line
 * selection, fenced code / locked line).
 */
export function continueList(text: string, sel: Sel): FormatEdit | null {
  const { from, to } = clampSel(text, sel);
  const fence = fenceCloseEdit(text, { from, to });
  if (fence) return fence;
  const info = new LineInfo(text);
  const l = info.lineOf(from);
  if (info.isLocked(l) || info.lineOf(to) !== l) return null;
  const line = info.line(l);
  const start = info.start(l);
  const col = from - start;
  const endOfLine = start + line.length;
  // Free quote line ("> text" / "| text", not a table row): continue with the same marker; an empty one ends it.
  const q = /^[ \t]{0,3}(?:(?:>[ \t]?)+|\|[ \t])/.exec(line);
  if (q && !(q[0].trimEnd().endsWith("|") && line.includes("|", q[0].length))) {
    if (col < q[0].length) return null;
    if (line.slice(q[0].length).trim() === "" && to === endOfLine && col === q[0].length)
      return { from: start, to: endOfLine, insert: "", selFrom: start, selTo: start };
    const marker = /\s$/.test(q[0]) ? q[0] : q[0] + " ";
    const insert = text.slice(start, from) + "\n" + marker + text.slice(to, endOfLine);
    const caret = from + 1 + marker.length;
    return minimalEdit(start, line, insert, caret, caret);
  }
  const m = LIST_ITEM_RE.exec(line);
  if (!m || col < m[0].length) return null;
  const indent = m[1] ?? "";
  const bullet = m[2];
  const num = m[3];
  const delim = m[4] ?? ".";
  const space = m[5] ?? " ";
  const task = m[6];

  // Empty item: end the list (drop the marker, keep the caret on the now empty line).
  if (line.slice(m[0].length).trim() === "" && to === endOfLine && col === m[0].length)
    return { from: start, to: endOfLine, insert: "", selFrom: start, selTo: start };

  const n = num ? Number(num) : 0;
  const nextPrefix = indent + (bullet ?? `${n + 1}${delim}`) + space + (task ? "[ ] " : "");
  let insert = text.slice(start, from) + "\n" + nextPrefix + text.slice(to, endOfLine);
  let end = endOfLine;
  // Renumber the numbered siblings that follow (same indent and delimiter, contiguous).
  if (num) {
    let k = n + 2;
    for (let j = l + 1; j < info.lines.length && !info.isLocked(j); j++) {
      const sj = info.line(j);
      const s = /^([ \t]*)(\d{1,9})([.)])([ \t]+)/.exec(sj);
      if (s?.[1] !== indent || s[3] !== delim) break;
      insert += `\n${indent}${k++}${sj.slice(indent.length + (s[2] ?? "").length)}`;
      end = info.start(j) + sj.length;
    }
  }
  const caret = from + 1 + nextPrefix.length;
  return minimalEdit(start, text.slice(start, end), insert, caret, caret);
}

/** An outside address a link may point at: http, https or mailto, no spaces or control characters. */
// eslint-disable-next-line no-control-regex -- an address with a control character is never made a link
const LINK_URL = /^(?:https?:\/\/|mailto:)[^\s<>\u0000-\u001F\u007F]+$/i;
export const isLinkUrl = (s: string): boolean => LINK_URL.test(s);

/** Markdown links `[text](destination)` on one line (no nesting, no line breaks). */
const INLINE_LINK = /(!?)\[((?:\\.|[^\\\]\n])*)\]\(([^()\s]*(?:\s+"[^"\n]*")?)\)/g;

/**
 * Insert link (Mod+K, toolbar): one edit, the same in every editor.
 *   * Caret or selection inside a link `[text](url)` and no `url` given: unwrap it to its text (the toggle).
 *   * With `url` (pasting an address over a selection): `[selection](url)`, caret after it. Null without a selection.
 *   * Selection that is an address: `[](address)`, caret between the brackets for the text.
 *   * Other selection: `[selection]()`, caret between the parentheses for the address.
 *   * Caret: `[]()`, caret between the brackets.
 * Null when the selection spans lines or sits on a locked line (fenced code, frontmatter).
 */
export function linkEdit(text: string, sel: Sel, url?: string): FormatEdit | null {
  const { from, to } = clampSel(text, sel);
  const info = new LineInfo(text);
  const l = info.lineOf(from);
  if (info.lineOf(to) !== l || info.isLocked(l)) return null;
  const start = info.start(l);
  const line = info.line(l);
  if (url === undefined) {
    for (const m of line.matchAll(INLINE_LINK)) {
      if (m[1]) continue; // an image
      const a = start + m.index;
      const b = a + m[0].length;
      if (from < a || to > b || (from === b && to === b) || (from === a && to === a)) continue;
      const inner = m[2] ?? "";
      return { from: a, to: b, insert: inner, selFrom: a, selTo: a + inner.length };
    }
  }
  const picked = text.slice(from, to);
  if (url !== undefined) {
    if (from === to || !isLinkUrl(url)) return null;
    const insert = `[${picked}](${url})`;
    const end = from + insert.length;
    return { from, to, insert, selFrom: end, selTo: end };
  }
  if (from !== to && isLinkUrl(picked.trim())) {
    const insert = `[](${picked.trim()})`;
    return { from, to, insert, selFrom: from + 1, selTo: from + 1 };
  }
  // The brackets hug the text: surrounding spaces of the selection stay outside.
  const lead = picked.length - picked.trimStart().length;
  const body = picked.trim();
  if (body === "") return { from, to: from, insert: "[]()", selFrom: from + 1, selTo: from + 1 };
  const a = from + lead;
  const b = a + body.length;
  const insert = `[${body}]()`;
  const caret = a + body.length + 3; // between the parentheses
  return { from: a, to: b, insert, selFrom: caret, selTo: caret };
}

/** Formats active at the selection (toolbar pressed state). */
export function activeFormats(text: string, sel: Sel): Set<FormatKind> {
  const out = new Set<FormatKind>();
  const { from, to } = clampSel(text, sel);
  const info = new LineInfo(text);
  const l = info.lineOf(from);
  if (info.isLocked(l)) return out;
  const line = info.line(l);
  const pk = prefixKind(PREFIX_RE.exec(line)?.[2]);
  if (pk) out.add(pk);
  if (info.lineOf(to) !== l) return out;
  const a = from - info.start(l);
  const b = to - info.start(l);
  for (const s of inlineSpans(line)) {
    // The caret counts as inside between the delimiters (not on the outer edges).
    if (s.from + s.open <= a && b <= s.to - s.close) out.add(s.kind);
  }
  return out;
}

const HEADING_LINE = /^(#{1,6})(?=[ \t]|$)/;

/**
 * Tab / Shift+Tab with an empty selection on an ATX heading line (`#` .. `######`, outside fenced code and other
 * locked lines): one more / one fewer `#`; Shift+Tab on a single `#` removes the heading marker and its space.
 * Returns null when the caret is not on a heading line (the normal indent rules apply); `{ edit: null }` when it is
 * one but nothing changes (Tab on level 6), so the key is still consumed.
 */
export function headingLevelEdit(
  text: string,
  sel: Sel,
  outdent: boolean,
): { edit: FormatEdit | null } | null {
  const { from, to } = clampSel(text, sel);
  if (from !== to) return null;
  const info = new LineInfo(text);
  const l = info.lineOf(from);
  if (info.isLocked(l)) return null;
  const m = HEADING_LINE.exec(info.line(l));
  if (!m) return null;
  const level = m[1]!.length;
  const start = info.start(l);
  if (!outdent) {
    if (level >= 6) return { edit: null };
    return { edit: { from: start, to: start, insert: "#", selFrom: from + 1, selTo: from + 1 } };
  }
  const n = level > 1 ? 1 : info.line(l).charAt(1) === " " ? 2 : 1;
  const at = Math.max(start, from - n);
  return { edit: { from: start, to: start + n, insert: "", selFrom: at, selTo: at } };
}
