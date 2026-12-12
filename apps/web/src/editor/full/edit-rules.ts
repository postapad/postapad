// Full-mode edit rules (docs/FORMAT.md "Full-mode editing", rules E-1 to E-6): pure functions (no DOM, no
// CodeMirror view) that decide what a user edit in the WYSIWYG view writes. They never run on load or save, and
// never on their own: each one shapes a single user action (a caret move, Backspace or Delete, typing a character)
// into one minimal change. edit-rules-extension.ts applies them to the editor; none of them runs while an IME
// composition is active.
//
// Positions are offsets in the editor's line view ("\n" between lines, doc-text.ts), so a CRLF or lone-CR line
// break counts as one position and its bytes are never touched by these rules.
//
//   E-1  caretTarget / formatExit: which side of a hidden closing marker the caret is on.
//   E-2  backspaceBlockPrefix: Backspace at the start of a block's text removes its hidden prefix.
//   E-3  deleteTarget / adjustDeletion: deleting never leaves a hidden marker without its partner; an element
//        whose text is deleted loses its markers too.
//   E-4  table cells: cellChange in table.ts.
//   E-5  commands: formatting.ts, identical in every mode (nothing here).
//   E-6  typedInsert: a typed character that would create or alter Markdown syntax is inserted escaped; an opening
//        code fence being typed stays pending (fence-typing.ts decides it).
//   E-7  typedClosingFence: a closing fence typed right above the closing fence Enter inserted joins it; the
//        caret goes to the line after the block.
//   A lone `-` typed under a paragraph (a list being started, not yet a setext underline) is drawn by the view, not
//   changed here: full-extension.ts typingDashField.
import { TreeFragment, type SyntaxNode, type Tree } from "@lezer/common";
import { findClusterBreak } from "@codemirror/state";
import { markdownParser } from "../markdown";
import type { InlineFormat } from "../formatting";
import { bodyStart } from "./full-model";
import { fenceOpenOf } from "../fences";

export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

export interface Span {
  from: number;
  to: number;
}

const parse = (text: string, tree?: Tree): Tree => tree ?? markdownParser.parse(text);
const lineStartOf = (text: string, pos: number) => text.lastIndexOf("\n", pos - 1) + 1;
const lineEndOf = (text: string, pos: number) => {
  const e = text.indexOf("\n", pos);
  return e < 0 ? text.length : e;
};

// ---- E-1: caret side at a hidden closing marker -----------------------------------------------------------------

/** Elements whose end is inclusive (typing at the end continues the format). */
const INCLUSIVE: Record<string, string> = {
  Emphasis: "EmphasisMark",
  StrongEmphasis: "EmphasisMark",
  Strikethrough: "StrikethroughMark",
};

/** The closing marker of an inline element whose markers full mode hides; null when there is none. */
function closingMarker(n: SyntaxNode): { close: Span; inclusive: boolean } | null {
  const mark = INCLUSIVE[n.name];
  if (mark) {
    const marks = n.getChildren(mark);
    const open = marks[0];
    const close = marks[marks.length - 1];
    if (open && close && close !== open && close.to === n.to && close.from > open.to)
      return { close: { from: close.from, to: close.to }, inclusive: true };
    return null;
  }
  if (n.name === "InlineCode") {
    const marks = n.getChildren("CodeMark");
    const open = marks[0];
    const close = marks[marks.length - 1];
    if (open && close && close !== open && close.from > open.to)
      return { close: { from: close.from, to: close.to }, inclusive: false };
    return null;
  }
  if (n.name === "Link" || n.name === "Image") {
    // Only a link with a destination hides its tail "](url)"; "[text]" alone is shown as typed.
    const marks = n.getChildren("LinkMark");
    if (marks.length < 3) return null;
    const closeText = marks[1]!;
    if (closeText.from <= marks[0]!.to) return null;
    return { close: { from: closeText.from, to: n.to }, inclusive: false };
  }
  return null;
}

/**
 * Where an empty caret at `pos` belongs. Both sides of a hidden closing marker look the same on screen:
 *   * at the end of emphasis, strong or strike text the caret goes INSIDE the closing marker (typing continues the
 *     format), through every closing marker that ends there (`***both***`);
 *   * at the end of a code span or a link text it goes OUTSIDE (typing does not extend them).
 * `from` is where the caret was before the move. A caret that came from the other side of the marker stays where
 * it is: ArrowRight at the end of bold text leaves the bold, ArrowLeft from after a link enters its text.
 * Returns `pos` when nothing applies.
 */
export function caretTarget(text: string, pos: number, from: number, tree?: Tree): number {
  if (pos < bodyStart(text)) return pos;
  const t = parse(text, tree);
  // Inclusive: walk back through the closing markers that end at the caret.
  let inner = pos;
  for (;;) {
    let next = inner;
    t.iterate({
      from: Math.max(0, inner - 1),
      to: inner,
      enter(n) {
        const c = closingMarker(n.node);
        if (c?.inclusive && c.close.to === inner) next = Math.min(next, c.close.from);
      },
    });
    if (next === inner) break;
    inner = next;
  }
  if (inner < pos) return from >= inner && from <= pos ? pos : inner;
  // Not inclusive: a caret at the start of a hidden link / code tail moves past it.
  let outer = pos;
  t.iterate({
    from: pos,
    to: pos + 1,
    enter(n) {
      const c = closingMarker(n.node);
      if (c && !c.inclusive && c.close.from === pos) outer = Math.max(outer, c.close.to);
    },
  });
  if (outer > pos) return from >= pos && from <= outer ? pos : outer;
  return pos;
}

const FORMAT_NODE: Partial<Record<InlineFormat, string>> = {
  bold: "StrongEmphasis",
  italic: "Emphasis",
  strike: "Strikethrough",
};

/**
 * The format command (Ctrl+B, Ctrl+I, strike) with an empty caret at the end of that element's text moves the
 * caret to the other side of the element's hidden closing marker instead of changing the text:
 *   * inside the marker (the format is on): past it, so what is typed next is plain;
 *   * right after the marker (the format is off there, E-1): back inside it, so typing continues the format.
 * Only hidden closing markers of other elements may lie between the caret and that marker. Returns the new caret
 * position, or null when the command should run as usual (E-5).
 */
export function formatExit(
  text: string,
  sel: Span,
  kind: InlineFormat,
  tree?: Tree,
): number | null {
  const name = FORMAT_NODE[kind];
  if (!name || sel.from !== sel.to || sel.from < bodyStart(text)) return null;
  const pos = sel.from;
  const t = parse(text, tree);
  // One step over an inclusive closing marker that starts (forward) or ends (backward) at `at`.
  const step = (at: number, forward: boolean): number => {
    let next = at;
    t.iterate({
      from: Math.max(0, at - 1),
      to: at + 1,
      enter(m) {
        const mc = closingMarker(m.node);
        if (!mc?.inclusive) return;
        if (forward && mc.close.from === at) next = Math.max(next, mc.close.to);
        if (!forward && mc.close.to === at) next = Math.min(next, mc.close.from);
      },
    });
    return next;
  };
  // The closing marker of a `name` element that starts (forward) or ends at `at`.
  const closeAt = (at: number, forward: boolean): Span | null => {
    let out: Span | null = null;
    t.iterate({
      from: Math.max(0, at - 1),
      to: at + 1,
      enter(n) {
        if (n.name !== name || out) return;
        const c = closingMarker(n.node);
        if (c && (forward ? c.close.from : c.close.to) === at) out = c.close;
      },
    });
    return out;
  };
  for (const forward of [true, false]) {
    for (let at = pos; ;) {
      const c = closeAt(at, forward);
      if (c) return forward ? c.to : c.from;
      const s = step(at, forward);
      if (s === at) break;
      at = s;
    }
  }
  return null;
}

// ---- E-2: Backspace at the start of a block ---------------------------------------------------------------------

/** Start of the run of hidden ranges that ends at `pos` (not crossing `limit`); `pos` when none ends there. */
function hiddenRunStart(hidden: readonly Span[], pos: number, limit: number): number {
  let p = pos;
  for (;;) {
    const h = hidden.find((r) => r.to === p && r.from < p && r.from >= limit);
    if (!h) return p;
    p = h.from;
  }
}

/** End of the run of hidden ranges that starts at `pos` (not crossing `limit`). */
function hiddenRunEnd(hidden: readonly Span[], pos: number, limit: number): number {
  let p = pos;
  for (;;) {
    const h = hidden.find((r) => r.from === p && r.to > p && r.to <= limit);
    if (!h) return p;
    p = h.to;
  }
}

// Innermost prefix first: a task box, a list marker, an ATX heading, one quote level. Group 1 is what stays.
const PREFIXES: { re: RegExp; node: string }[] = [
  {
    re: /^([ \t]*(?:>[ \t]?)*[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)\[[ xX]\][ \t]$/,
    node: "TaskMarker",
  },
  { re: /^([ \t]*(?:>[ \t]?)*)[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)$/, node: "ListMark" },
  { re: /^([ \t]*(?:>[ \t]?)*[ \t]*)#{1,6}(?:[ \t]+|$)$/, node: "HeaderMark" },
  { re: /^((?:[ \t]*>[ \t]?)*)[ \t]*>[ \t]?$/, node: "QuoteMark" },
];

/**
 * E-2. Backspace with the caret at the start of a block's visible text removes only the block's hidden prefix,
 * innermost first: a task box ("- [ ] x" -> "- x"), a list marker ("  - x" -> "  x", indentation kept), a heading
 * marker ("## x" -> "x"), one quote level ("> > x" -> "> x"). Hidden opening markers between the prefix and the
 * caret (as in "- **x**") are skipped. Code blocks and the frontmatter are never affected. Returns null when
 * Backspace should do its usual thing.
 */
export function backspaceBlockPrefix(
  text: string,
  pos: number,
  hidden: readonly Span[] = [],
  tree?: Tree,
): TextChange | null {
  if (pos <= bodyStart(text)) return null;
  const lineStart = lineStartOf(text, pos);
  const t = parse(text, tree);
  // The prefix ends at the caret or before the hidden opening markers right before it, one at a time.
  for (let at = pos; ;) {
    const before = text.slice(lineStart, at);
    for (const { re, node } of PREFIXES) {
      const m = re.exec(before);
      if (!m) continue;
      const from = lineStart + (m[1] ?? "").length;
      // The removed text must really be that syntax (not "- x" inside a code block).
      const markAt = from + Math.max(0, text.slice(from, at).search(/[^ \t]/));
      if (t.resolveInner(markAt, 1).name !== node) return null;
      return { from, to: at, insert: "" };
    }
    const h = hidden.find((r) => r.to === at && r.from < at && r.from >= lineStart);
    if (!h) return null;
    at = h.from;
  }
}

// ---- E-3: deleting next to hidden markers -----------------------------------------------------------------------

/**
 * E-3. Backspace (forward = false) or Delete (forward = true) with an empty caret next to hidden inline markers
 * deletes the nearest visible character beyond them, never the markers (which would expose or break the pair).
 * At the edge of the line it deletes the line break instead. Returns null when the character next to the caret is
 * not hidden (the usual deletion applies); a change with from === to means "nothing to delete".
 */
export function deleteTarget(
  text: string,
  pos: number,
  forward: boolean,
  hidden: readonly Span[],
): TextChange | null {
  const lineStart = lineStartOf(text, pos);
  const lineEnd = lineEndOf(text, pos);
  const line = text.slice(lineStart, lineEnd);
  if (!forward) {
    const at = hiddenRunStart(hidden, pos, lineStart);
    if (at === pos) return null;
    if (at === lineStart)
      return at === 0 ? { from: 0, to: 0, insert: "" } : { from: at - 1, to: at, insert: "" };
    return { from: lineStart + findClusterBreak(line, at - lineStart, false), to: at, insert: "" };
  }
  const at = hiddenRunEnd(hidden, pos, lineEnd);
  if (at === pos) return null;
  if (at === lineEnd)
    return at === text.length
      ? { from: at, to: at, insert: "" }
      : { from: at, to: at + 1, insert: "" };
  return { from: at, to: lineStart + findClusterBreak(line, at - lineStart, true), insert: "" };
}

interface Pair {
  /** Node name (elements of the same kind and markers merge when the text between them is deleted). */
  name: string;
  open: Span;
  close: Span;
  /**
   * The element goes away with its text (emphasis, strong, strike, code, autolink, link, image): a link without
   * text would be invisible in full mode.
   */
  emptyable: boolean;
  /** Its markers can be joined with a following element of the same kind (not links: two destinations). */
  mergeable: boolean;
}

/** Inline elements with hidden markers overlapping [from, to), and escapes / hard breaks with a hidden backslash. */
function markersIn(tree: Tree, text: string, from: number, to: number) {
  const pairs: Pair[] = [];
  const escapes: { slash: Span; rest: Span }[] = [];
  tree.iterate({
    from: Math.max(0, from - 1),
    to: Math.min(text.length, to + 1),
    enter(n) {
      const name = n.name;
      const c = closingMarker(n.node);
      if (c) {
        const open =
          name === "Link" || name === "Image"
            ? { from: n.from, to: n.node.getChild("LinkMark")!.to }
            : (() => {
                const m = n.node.firstChild!;
                return { from: m.from, to: m.to };
              })();
        const link = name === "Link" || name === "Image";
        pairs.push({ name, open, close: c.close, emptyable: true, mergeable: !link });
      } else if (name === "Autolink") {
        const marks = n.node.getChildren("LinkMark");
        if (marks.length === 2)
          pairs.push({
            name,
            open: { from: marks[0]!.from, to: marks[0]!.to },
            close: { from: marks[1]!.from, to: marks[1]!.to },
            emptyable: true,
            mergeable: false,
          });
      } else if (name === "Escape") {
        escapes.push({
          slash: { from: n.from, to: n.from + 1 },
          rest: { from: n.from + 1, to: n.to },
        });
      } else if (name === "HardBreak" && text.charAt(n.from) === "\\") {
        escapes.push({
          slash: { from: n.from, to: n.from + 1 },
          rest: { from: n.from + 1, to: n.from + 2 },
        });
      }
    },
  });
  return { pairs, escapes };
}

/**
 * E-3 for any deletion (Backspace, Delete, a word deletion, cut, typing or pasting over a selection), given as
 * changes of the original text (sorted, not overlapping). Only markers full mode hides (`isHidden`) count:
 *   * a deletion that covers one marker of a pair but not the other keeps that marker (the element shrinks to
 *     its remaining text instead of exposing or re-pairing a lone marker);
 *   * when the whole text of an emphasis, strong, strike, code, autolink, link or image element is deleted and
 *     nothing is typed in its place, its now-empty markers (and a link's destination) are deleted too (never
 *     "****", which would read as a rule, nor an invisible "[](url)");
 *   * when everything between two elements of the same kind and markers is deleted, the markers between them are
 *     deleted too and the two become one ("**a** **b**" without the space is "**ab**");
 *   * deleting an escaped character deletes its hidden backslash; deleting the line break after a hidden
 *     hard-break backslash deletes the backslash; a hidden backslash whose character stays is kept.
 * Returns the adjusted changes, or null when nothing needs adjusting.
 */
export function adjustDeletion(
  text: string,
  changes: readonly TextChange[],
  isHidden: (r: Span) => boolean,
  tree?: Tree,
): TextChange[] | null {
  const dels = changes.filter((c) => c.to > c.from);
  if (dels.length === 0) return null;
  const t = parse(text, tree);
  const extra: Span[] = [];
  const keep: Span[] = [];
  const deleted = () => [...dels, ...extra];
  const touched = (r: Span) => deleted().some((d) => d.from < r.to && d.to > r.from);
  const covered = (r: Span) => {
    let p = r.from;
    for (const d of deleted().sort((a, b) => a.from - b.from))
      if (d.from <= p && d.to > p) p = d.to;
    return p >= r.to;
  };
  const insertIn = (r: Span) => changes.some((c) => c.insert && c.from >= r.from && c.from <= r.to);
  const { pairs, escapes } = markersIn(t, text, dels[0]!.from, dels[dels.length - 1]!.to);
  // Inner elements first, so an outer element sees the markers its emptied children lost.
  pairs.sort((a, b) => a.close.to - a.open.from - (b.close.to - b.open.from));
  for (const p of pairs) {
    if (!isHidden(p.open) || !isHidden(p.close)) continue;
    const o = touched(p.open);
    const c = touched(p.close);
    if (o && c) continue;
    if (o || c) {
      keep.push(o ? p.open : p.close);
      continue;
    }
    const inner = { from: p.open.to, to: p.close.from };
    if (p.emptyable && inner.to > inner.from && covered(inner) && !insertIn(inner))
      extra.push(p.open, p.close);
  }
  // Two elements of the same kind and markers whose text in between is deleted become one element:
  // "**a** **b**" without the space is "**ab**", never "**a****b**" (one element showing "****"). Outer pairs
  // first, then the inner ones whose gap now holds only deleted markers.
  const markerText = (s: Span) => text.slice(s.from, s.to);
  const intact = (p: Pair) =>
    [p.open, p.close].every((s) => isHidden(s) && !touched(s)) && p.mergeable;
  for (let grew = true; grew;) {
    grew = false;
    for (const p of pairs)
      for (const q of pairs) {
        if (p.name !== q.name || q.open.from < p.close.to || !intact(p) || !intact(q)) continue;
        if (markerText(p.close) !== markerText(q.open)) continue;
        const gap = { from: p.close.to, to: q.open.from };
        if (gap.to <= gap.from || !covered(gap) || insertIn(gap)) continue;
        extra.push(p.close, q.open);
        grew = true;
      }
  }
  for (const e of escapes) {
    if (!isHidden(e.slash)) continue;
    const s = touched(e.slash);
    if (covered(e.rest) && !s) extra.push(e.slash);
    else if (s && !touched(e.rest)) keep.push(e.slash);
  }
  if (keep.length === 0 && extra.length === 0) return null;

  // Rebuild: original changes minus the kept markers, plus the extra deletions; inserts stay with their change.
  const out: TextChange[] = [];
  for (const ch of changes) {
    let pieces: Span[] = [{ from: ch.from, to: ch.to }];
    for (const k of keep)
      pieces = pieces.flatMap((s) =>
        k.to <= s.from || k.from >= s.to
          ? [s]
          : [
              { from: s.from, to: Math.max(s.from, k.from) },
              { from: Math.min(s.to, k.to), to: s.to },
            ].filter((x) => x.to > x.from),
      );
    // Text typed over the selection goes where the selection started, after a kept opening marker.
    let at = ch.from;
    for (const k of keep) if (k.from <= at && k.to > at) at = k.to;
    let placed = !ch.insert;
    for (const s of pieces) {
      if (!placed && s.from === at) {
        out.push({ from: s.from, to: s.to, insert: ch.insert });
        placed = true;
      } else out.push({ from: s.from, to: s.to, insert: "" });
    }
    if (!placed) out.push({ from: at, to: at, insert: ch.insert });
  }
  for (const x of extra) out.push({ from: x.from, to: x.to, insert: "" });
  // Merge overlapping or touching changes. The text is the same: everything in the merged range is deleted and
  // the typed text sits where the deletion is.
  out.sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: TextChange[] = [];
  for (const c of out) {
    const last = merged[merged.length - 1];
    if (last && c.from <= last.to) {
      last.to = Math.max(last.to, c.to);
      last.insert += c.insert;
    } else merged.push({ ...c });
  }
  return merged.filter((c) => c.to > c.from || c.insert);
}

// ---- E-6: typed punctuation that would become syntax ------------------------------------------------------------

/** Characters E-6 checks. Every other character (letters, Hangul, space, `]`) is inserted as typed. */
export const SYNTAX_CHARS = "\\`*_~[!<>#-+=.)|";

/**
 * A block marker being typed at a line start: list markers, heading hashes, a quote marker, after optional
 * indentation and quote markers. Group 1 is what comes before it.
 */
const PENDING_RE = /^([ \t]*(?:>[ \t]?)*)([-+*]|#{1,6}|\d{1,9}[.)]|>)$/;

/**
 * A line-start marker typed as is because the next key may complete a shortcut ("- ", "1. ", "# ", "> "), or
 * (kind "fence") the run of an opening code fence typed as is, which Enter keeps and leaving the line escapes.
 */
export interface PendingMarker {
  /** Where a backslash goes if the marker turns out not to be a shortcut. */
  at: number;
  /** The caret position right after the marker. */
  end: number;
  kind?: "block" | "fence";
  /** The fence run (kind "fence"). */
  run?: Span & { ch: string };
}

/** One backslash before every character of [from, to): a run escaped as a whole, so no part of it pairs later. */
export const escapeRun = (from: number, to: number): TextChange[] =>
  Array.from({ length: Math.max(0, to - from) }, (_, i) => ({
    from: from + i,
    to: from + i,
    insert: "\\",
  }));

export interface TypedResult {
  changes: TextChange[];
  /** Caret after the change (in the new text). */
  cursor: number;
  /** A line-start marker that the next typed character decides on. */
  pending: PendingMarker | null;
}

/** A candidate text: the original with some edits, parsed incrementally from the original's tree when known. */
interface Variant {
  text: string;
  tree: Tree;
}

/** `text` with `edits` (sorted, not overlapping, positions in `text`) applied and parsed. */
function variant(text: string, tree: Tree | undefined, edits: readonly TextChange[]): Variant {
  let out = "";
  let last = 0;
  let delta = 0;
  const ranges: { fromA: number; toA: number; fromB: number; toB: number }[] = [];
  for (const e of edits) {
    out += text.slice(last, e.from) + e.insert;
    ranges.push({
      fromA: e.from,
      toA: e.to,
      fromB: e.from + delta,
      toB: e.from + delta + e.insert.length,
    });
    delta += e.insert.length - (e.to - e.from);
    last = e.to;
  }
  out += text.slice(last);
  const fragments = tree
    ? TreeFragment.applyChanges(TreeFragment.addTree(tree), ranges)
    : undefined;
  return { text: out, tree: markdownParser.parse(out, fragments) };
}

/**
 * "name:from:to" of the syntax nodes from `from` on, in document order. Positions in an escaped variant are mapped
 * back (`skip` = where its backslash is; that Escape node is left out). Children that start after `limit` (the end
 * of the edited line) are represented by the first one only: Markdown parses each block from its start, so once a
 * block starts at the same place in both texts, everything after it is the same.
 */
function structure(v: Variant, from: number, limit: number, skip: number | null): string[] {
  const out: string[] = [];
  const map = (p: number) => (skip !== null && p > skip ? p - 1 : p);
  const visit = (node: SyntaxNode) => {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.to < from) continue;
      if (map(c.from) > limit) {
        out.push(`|${c.name}:${map(c.from)}`);
        return;
      }
      if (skip !== null && c.name === "Escape" && c.from === skip) continue;
      out.push(`${c.name}:${map(c.from)}:${map(c.to)}`);
      visit(c);
    }
  };
  visit(v.tree.topNode);
  return out;
}

/**
 * Whether the backslash at `at` of `escaped` (= `plain` with a backslash inserted at `at`) changes nothing but the
 * meaning of the character after it: same blocks, same inline elements, same extents. Compared from the line
 * before `at` (a setext underline changes the paragraph above). A backslash that is not an escape (inside a code
 * span it is literal) cannot help, so it counts as neutral: the character goes in as typed.
 */
function escapeIsNeutral(plain: Variant, escaped: Variant, at: number): boolean {
  if (escaped.tree.resolveInner(at, 1).name !== "Escape") return true;
  const ls = lineStartOf(plain.text, at);
  const from = ls > 0 ? lineStartOf(plain.text, ls - 1) : 0;
  const limit = lineEndOf(plain.text, at);
  const a = structure(plain, from, limit, null);
  const b = structure(escaped, from, limit, at);
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * The typed `*` or `~` at `pos` of `plain` closes an emphasis, strong or strike element that ends right there,
 * and its opening marker was not already part of an element in `base` (the text before typing).
 */
function closesPair(plain: Variant, base: Variant, pos: number): boolean {
  const ch = plain.text.charAt(pos);
  if (ch !== "*" && ch !== "~") return false;
  const n = plain.tree.resolveInner(pos, 1);
  const parent = n.parent;
  if (!parent || (n.name !== "EmphasisMark" && n.name !== "StrikethroughMark")) return false;
  if (!(parent.name in INCLUSIVE) || n.to !== parent.to || parent.to !== pos + 1) return false;
  const open = parent.firstChild;
  if (!open || n.from <= open.to) return false;
  const before = base.tree.resolveInner(open.from, 1).name;
  return before !== "EmphasisMark" && before !== "StrikethroughMark";
}

/** An odd run of backslashes ends at `pos`: the user escaped the next character themselves. */
function escapedByUser(text: string, pos: number): boolean {
  let k = 0;
  while (pos - k - 1 >= 0 && text.charAt(pos - k - 1) === "\\") k++;
  return k % 2 === 1;
}

/**
 * E-6. The user typed `ch` over [from, to) of `text` (an empty range when nothing is selected); `tree` is the
 * syntax tree of `text` when known (it makes the checks incremental). Returns what to insert instead of `ch` as
 * is, or null when `ch` goes in unchanged:
 *   * `ch` is one of SYNTAX_CHARS and inserting it as is would create or alter Markdown syntax (a different
 *     block or inline structure than with the character escaped): it is inserted as `\ch` (full mode hides the
 *     backslash);
 *   * exempt: a block marker typed at the end of a line start (`-`, `+`, `*`, `#`..`######`, `>`, `1.`, `1)`):
 *     it stays as typed (pending), because a following space makes the shortcut `- `, `1. `, `# `, `> `; a `*`
 *     or `~` that closes an emphasis, strong or strike element ending at the caret (`*a*`, `**a**`, `~~a~~`)
 *     whose opening marker was plain text; a character right after an unescaped backslash;
 *   * the character typed right after a pending marker decides on it: a space or tab keeps the shortcut; any
 *     other character with which the marker would still be syntax (`>5` is a quote) escapes the marker.
 *   * code fences: the backtick or tilde that makes the line (after indentation and quote markers) a run of 3
 *     with nothing after the caret, outside a code block, goes in as typed and is pending (kind "fence"); more
 *     run characters and an info string keep it pending; a backtick in a backtick fence's info string escapes the
 *     whole run, then is decided as usual. Enter or leaving the line decides on the run (fence-typing.ts).
 *   * a backtick that is escaped escapes the plain backticks right before it too, so no part of the run pairs.
 */
export function typedInsert(
  text: string,
  from: number,
  to: number,
  ch: string,
  pendingIn: PendingMarker | null = null,
  tree?: Tree,
): TypedResult | null {
  if (ch.length !== 1 || from < bodyStart(text)) return null;
  const fenceRun = pendingIn?.kind === "fence" ? pendingIn.run : undefined;
  if (fenceRun && pendingIn && from === to && pendingIn.end === from) {
    if (ch === fenceRun.ch && from === fenceRun.to)
      return {
        changes: [{ from, to, insert: ch }],
        cursor: from + 1,
        pending: { ...pendingIn, end: from + 1, run: { ...fenceRun, to: from + 1 } },
      };
    if (ch === "`" && fenceRun.ch === "`") {
      // No fence after all: the run is escaped as a whole, then the backtick is decided on that text.
      const esc = escapeRun(fenceRun.from, fenceRun.to);
      const n = esc.length;
      const escText =
        text.slice(0, fenceRun.from) +
        text.slice(fenceRun.from, fenceRun.to).replace(/./g, "\\$&") +
        text.slice(fenceRun.to);
      const r = typedInsert(escText, from + n, from + n, ch);
      const rest = r
        ? r.changes.map((c) => ({ from: c.from - n, to: c.to - n, insert: c.insert }))
        : [{ from, to, insert: ch }];
      return { changes: [...esc, ...rest], cursor: r ? r.cursor : from + n + 1, pending: null };
    }
  }
  const pending = pendingIn?.kind === "fence" ? null : pendingIn;
  const base = text.slice(0, from) + text.slice(to);
  const lineSoFar = (s: string, p: number) => s.slice(lineStartOf(s, p), p) + ch;
  const typed: TextChange = { from, to, insert: ch };
  const slashAt = (p: number): TextChange => ({ from: p, to: p, insert: "\\" });

  // The marker typed just before: is it still syntax with this character? (Positions before `from` are the same
  // in `text` and in `base`.)
  let marker: TextChange[] = [];
  if (pending && from === to && pending.end === from && ch !== " " && ch !== "\t") {
    if (!PENDING_RE.test(lineSoFar(base, from))) {
      const plain = variant(text, tree, [typed]);
      if (!escapeIsNeutral(plain, variant(text, tree, [slashAt(pending.at), typed]), pending.at))
        marker = [slashAt(pending.at)];
    }
  }
  const shift = marker.length; // the marker's backslash comes before the caret
  // The text without the typed character; not parsed, as most keys need no syntax check at all.
  const slash = marker[0];
  const cur =
    (slash
      ? text.slice(0, slash.from) + "\\" + text.slice(slash.from, from)
      : text.slice(0, from)) + text.slice(to);
  const pos = from + shift;
  // A pending marker right before a new one (">" then "-") stays undecided with it: the next character decides on
  // the first one (">-x" is stored "\>-x"), which is what makes the line syntax.
  const outer = pending && from === to && pending.end === from && !slash ? pending : null;

  let escape = false;
  let next: PendingMarker | null = null;
  const runEsc: TextChange[] = [];
  if (SYNTAX_CHARS.includes(ch)) {
    const m = PENDING_RE.exec(lineSoFar(cur, pos));
    const plain = () => variant(text, tree, [...marker, typed]);
    if (m && cur.slice(pos, lineEndOf(cur, pos)) === "") {
      const markerStart = lineStartOf(cur, pos) + m[1]!.length;
      // "1." is escaped before its dot ("1\."); other markers before their first character.
      const at = /\d/.test(m[2]!.charAt(0)) ? pos : markerStart;
      const escaped = () =>
        at === pos
          ? variant(text, tree, [...marker, { from, to, insert: "\\" + ch }])
          : variant(text, tree, [...marker, slashAt(at - shift), typed]);
      if (outer) next = { at: outer.at, end: pos + 1 };
      else if (!escapeIsNeutral(plain(), escaped(), at)) next = { at, end: pos + 1 };
    } else if (!escapedByUser(cur, pos)) {
      const escaped = variant(text, tree, [...marker, { from, to, insert: "\\" + ch }]);
      const p = plain();
      if (!escapeIsNeutral(p, escaped, pos)) {
        const lineStart = lineStartOf(cur, pos);
        const fence =
          (ch === "`" || ch === "~") && cur.slice(pos, lineEndOf(cur, pos)) === ""
            ? fenceOpenOf(lineSoFar(cur, pos))
            : null;
        if (fence?.info === "" && fence.len === 3) {
          // An opening code fence: as typed, pending until Enter or leaving the line decides on it.
          const runFrom = lineStart + fence.runAt;
          return {
            changes: [...marker, typed],
            cursor: pos + 1,
            pending: {
              at: runFrom,
              end: pos + 1,
              kind: "fence",
              run: { from: runFrom, to: pos + 1, ch },
            },
          };
        }
        const before = variant(text, tree, [...marker, { from, to, insert: "" }]);
        escape = !closesPair(p, before, pos);
        // The plain backticks right before an escaped one are escaped with it (never a code mark).
        if (escape && ch === "`")
          for (let q = pos - 1; q >= lineStart && cur.charAt(q) === "`"; q--) {
            if (escapedByUser(cur, q) || before.tree.resolveInner(q, 1).name === "CodeMark") break;
            runEsc.push({ from: q - shift, to: q - shift, insert: "\\" });
          }
      }
    }
  }
  if (marker.length === 0 && !escape && !next) return null;
  const changes: TextChange[] = [
    ...marker,
    ...runEsc.reverse(),
    { from, to, insert: (escape ? "\\" : "") + ch },
  ];
  return { changes, cursor: pos + (escape ? 2 : 1) + runEsc.length, pending: next };
}

// ---- E-7: a closing fence typed right above the one Enter inserted ----------------------------------------------

/**
 * E-7. Inside a fenced code block whose closing fence Enter inserted (`closers`: the line starts of such fences),
 * the typed backtick or tilde that makes the caret's line a fence run at least as long as that closing fence,
 * with nothing after the caret, when the next line is that closing fence: instead of a second fence, the typed run
 * and the line break before it are removed, so the block is closed exactly once, and the caret goes to the start
 * of the line after the closing fence, so what is typed next is outside the block. That line is the next one when
 * it is empty (only blanks and the fence's quote markers); otherwise a line break is inserted after the closing
 * fence, with the fence's indentation and quote markers (the new line stays in the same list item or quote).
 * Returns null when this does not apply.
 */
export function typedClosingFence(
  text: string,
  from: number,
  to: number,
  ch: string,
  closers: readonly number[],
): TypedResult | null {
  if (from !== to || (ch !== "`" && ch !== "~") || from < bodyStart(text)) return null;
  const lineStart = lineStartOf(text, from);
  const lineEnd = lineEndOf(text, from);
  if (lineEnd !== from || lineEnd >= text.length || lineStart === 0) return null;
  const next = lineEnd + 1;
  if (!closers.includes(next)) return null;
  const closeLine = text.slice(next, lineEndOf(text, next));
  const close = fenceOpenOf(closeLine);
  if (close?.ch !== ch || close.info.trim() !== "") return null;
  const typed = text.slice(lineStart, from) + ch;
  const quote = closeLine.slice(0, close.quote.length);
  if (!typed.startsWith(quote)) return null;
  const run = /^ {0,3}([`~]+)$/.exec(typed.slice(quote.length))?.[1] ?? "";
  if (run.length < close.len || !run.startsWith(ch) || run.replaceAll(ch, "") !== "") return null;
  const removed = from - (lineStart - 1);
  const changes: TextChange[] = [{ from: lineStart - 1, to: from, insert: "" }];
  const closeEnd = lineEndOf(text, next);
  const indent = closeLine.slice(0, close.runAt);
  const bare = (s: string) => s.replace(/[ \t]/g, "");
  if (closeEnd < text.length) {
    const after = text.slice(closeEnd + 1, lineEndOf(text, closeEnd + 1));
    if (bare(after) === bare(indent))
      return { changes, cursor: lineEndOf(text, closeEnd + 1) - removed, pending: null };
  }
  const prefix = indent.endsWith(">") ? indent + " " : indent;
  changes.push({ from: closeEnd, to: closeEnd, insert: "\n" + prefix });
  return { changes, cursor: closeEnd + 1 + prefix.length - removed, pending: null };
}

/** `isHidden` for adjustDeletion from a list of hidden ranges. */
export const hiddenBy =
  (hidden: readonly Span[]) =>
  (r: Span): boolean =>
    hidden.some((h) => h.from <= r.from && h.to >= r.to);
