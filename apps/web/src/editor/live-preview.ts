// Live-preview MODEL ("Formatted" mode): pure (no DOM, no CodeMirror view), unit-testable. Computes WHAT to
// decorate from the text, its syntax tree and the selection ranges; cm-extensions.ts turns the specs into
// CodeMirror decorations. The text itself is never changed.
//
//   * Emphasis, strong, ~~strike~~, inline code and list markers are rendered (markers hidden) unless a selection
//     touches that element (edges included, so typing at an end keeps it raw); a heading shows its "## " while a
//     selection is on its line.
//   * "> text" lines render with a quote bar; fenced/indented code blocks get a code view (fences hidden unless
//     the selection is inside the block); task items "- [ ]" become checkboxes.
//   * Outside links ("[text](https://...)", "<https://...>", bare addresses) are drawn as links, their markers
//     hidden, unless a selection touches them.
//   * With the list indent option, a list item's leading whitespace is drawn as a fixed width per nesting level
//     (display only: the spaces stay in the text).
//   * Lenient nesting (display only, the text is never changed): CommonMark nests a list item only from its parent's
//     content column on, so "1. a" followed by "  1. b" (2 spaces, not 3) makes b a sibling, and a deeper line
//     "    1. c" becomes plain text of b's paragraph. Notes written that way still show what was meant: a list item
//     line inside a list item's paragraph, indented past that item's marker column, is drawn as a list item, and
//     nesting levels follow the indentation (an item is one level deeper than the nearest item above it with a
//     smaller indent). Exported and saved text stays byte-exact; other Markdown renderers read it as CommonMark.
//   * Empty selection list = editor not focused: everything renders.
import type { Tree } from "@lezer/common";
import { findLabelMatches, parseNote, splitNoteSource } from "@postapad/core";
import { markdownParser } from "./markdown";
import { labelExtentOf } from "./chip-model";
import { pushNoteLinks } from "./links/link-chips";
import { pushStamps } from "./stamp-chips";
import { pushDateChips } from "./date-chips";
import type { LinkResolver } from "./links/link-resolver";

export interface SelRange {
  from: number;
  to: number;
}

export type InlineSpec =
  /** Hide [from, to) (Markdown markers). */
  | { type: "hide"; from: number; to: number }
  /** Replace a bullet list marker [from, to) with a bullet glyph. */
  | { type: "bullet"; from: number; to: number }
  /** Mark [from, to) with a CSS class. */
  | { type: "mark"; from: number; to: number; cls: string }
  /**
   * Task list item: replace [from, to) (bullet marker through the box and its space; for an ordered item only the
   * box) with a checkbox.
   */
  | { type: "task"; from: number; to: number; checked: boolean }
  /**
   * Replace [from, to) (a note link with no text) by `text`, the target's current title, in a chip of class `cls`.
   * Display only: the stored text is the link as written.
   */
  | { type: "chiptext"; from: number; to: number; text: string; cls: string; title?: string }
  /** Line decoration (class) for the line starting at `at`. */
  | { type: "line"; at: number; cls: string }
  /**
   * Replace [from, to) (a `$...$` / `$$...$$` span, or whole lines for a `$$` block) with the drawn formula `tex`.
   * Display only: the stored text is the formula as written.
   */
  | { type: "math"; from: number; to: number; tex: string; display: boolean; block: boolean };

/** Start offset of every line ("\n" separated). */
export function lineStarts(text: string): number[] {
  const out = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) out.push(i + 1);
  return out;
}

/** 0-based line index containing offset `pos` (binary search over `starts`). */
export function lineAt(starts: readonly number[], pos: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] ?? 0) <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

const touches = (s: SelRange, from: number, to: number) => s.from <= to && s.to >= from;

/** Inline elements rendered in place: lezer node name -> CSS class and the child node holding the markers. */
const INLINE: Record<string, { cls: string; mark: string }> = {
  Emphasis: { cls: "cm-md-em", mark: "EmphasisMark" },
  StrongEmphasis: { cls: "cm-md-strong", mark: "EmphasisMark" },
  Strikethrough: { cls: "cm-md-strike", mark: "StrikethroughMark" },
  InlineCode: { cls: "cm-md-code", mark: "CodeMark" },
};

const isBlank = (c: string) => c === " " || c === "\t";

/** Display options of the live preview (none of them changes the text). */
export interface PreviewOptions {
  /** Draw list nesting with a fixed width per level (cm-md-li-N line classes) instead of the typed whitespace. */
  listIndent?: boolean;
  /** Draw outside links (default on). Full mode draws its own (full/full-model.ts). */
  outsideLinks?: boolean;
  /** Draw `$x$` / `$$x$$` as math (the mathRendering setting). */
  math?: boolean;
}

/** Deepest list level with its own indent class (deeper levels share it). */
export const MAX_LIST_LEVEL = 9;
/** An outside link drawn as a link: a plain click opens it (links/link-clicks.ts). */
export const LINK_CLASS = "cm-md-link";

const LIST_NODES = new Set(["BulletList", "OrderedList"]);

/** A list item line: leading blanks, then the marker followed by a blank or the line end. */
const ITEM_LINE = /^([ \t]*)([-*+]|\d{1,9}[.)])(?=[ \t]|$)/;
/** A task box after a list marker: blanks, then "[ ]" or "[x]" followed by a blank or the line end. */
const TASK_BOX = /^[ \t]+(\[[ xX]\])(?=[ \t]|$)/;

/** Display column after `lead` (tab stops every 4 columns, as CommonMark counts them). */
function columnOf(lead: string): number {
  let c = 0;
  for (const ch of lead) c = ch === "\t" ? c + 4 - (c % 4) : c + 1;
  return c;
}

/**
 * Compute the live preview for `text` given the editor selections (empty list = not focused: render
 * everything). `tree` is the editor's parse of `text` when available; otherwise the text is parsed here.
 */
export function computeLivePreview(
  text: string,
  selections: readonly SelRange[],
  tree: Tree = markdownParser.parse(text),
  labels: readonly LabelStyle[] = [],
  links?: LinkResolver,
  opts: PreviewOptions = {},
): InlineSpec[] {
  const starts = lineStarts(text);
  const outside = opts.outsideLinks !== false;
  const startOf = (l: number) => starts[l] ?? 0;
  const lineSpan = (from: number, to: number): [number, number] => [
    lineAt(starts, from),
    lineAt(starts, Math.max(from, to - 1)),
  ];

  // Lines that must stay raw: the lines holding a selection.
  const raw = new Set<number>();
  for (const s of selections) {
    const b = lineAt(starts, s.to);
    for (let l = lineAt(starts, s.from); l <= b; l++) raw.add(l);
  }
  const rawSpan = (from: number, to: number) => {
    const [a, b] = lineSpan(from, to);
    for (let l = a; l <= b; l++) if (raw.has(l)) return true;
    return false;
  };
  const touched = (from: number, to: number) => selections.some((s) => touches(s, from, to));

  const out: InlineSpec[] = [];
  const lineEndOf = (l: number) => (l + 1 < starts.length ? startOf(l + 1) - 1 : text.length);

  // Visual nesting (lenient, see the header): marker columns of the open items of the current list block.
  const itemCols: number[] = [];
  const levelAt = (col: number): number => {
    while (itemCols.length > 0 && (itemCols[itemCols.length - 1] ?? 0) >= col) itemCols.pop();
    const level = itemCols.length;
    itemCols.push(col);
    return level;
  };
  /** Track an item's level and, with the list indent option, draw its indent per level. */
  const itemIndent = (lineStart: number, markFrom: number): void => {
    const lead = text.slice(lineStart, markFrom);
    const level = levelAt(columnOf(lead));
    // Only when the marker starts the line after blanks (not after a quote marker).
    if (!opts.listIndent || !/^[ \t]*$/.test(lead)) return;
    if (lead.length > 0) out.push({ type: "hide", from: lineStart, to: markFrom });
    if (level > 0)
      out.push({
        type: "line",
        at: lineStart,
        cls: `cm-md-li cm-md-li-${String(Math.min(level, MAX_LIST_LEVEL))}`,
      });
  };
  /** A list item line that CommonMark reads as paragraph text (lenient nesting): its marker drawn like a real one. */
  const lenientItem = (lineStart: number, lineEnd: number, m: RegExpExecArray): void => {
    const markFrom = lineStart + (m[1] ?? "").length;
    const markTo = markFrom + (m[2] ?? "").length;
    itemIndent(lineStart, markFrom);
    const bullet = /^[-*+]$/.test(m[2] ?? "");
    const box = TASK_BOX.exec(text.slice(markTo, lineEnd));
    if (box) {
      const boxTo = markTo + box[0].length;
      const boxFrom = boxTo - 3;
      const end = isBlank(text.charAt(boxTo)) ? boxTo + 1 : boxTo;
      if (touched(markFrom, end)) return;
      const checked = /x/i.test(box[1] ?? "");
      if (!bullet) out.push({ type: "mark", from: markFrom, to: markTo, cls: "cm-md-olmark" });
      out.push({ type: "task", from: bullet ? markFrom : boxFrom, to: end, checked });
      if (checked && lineEnd > end)
        out.push({ type: "mark", from: end, to: lineEnd, cls: "cm-md-task-done" });
      return;
    }
    if (touched(markFrom, markTo + 1)) return;
    if (bullet) out.push({ type: "bullet", from: markFrom, to: markTo });
    else out.push({ type: "mark", from: markFrom, to: markTo, cls: "cm-md-olmark" });
  };
  const quoteLines = new Set<number>();
  const mathFrom = opts.math === true ? text.length - splitNoteSource(text).body.length : 0;
  tree.iterate({
    enter(n) {
      const name = n.name;
      // Any top-level block other than a list ends the visual nesting levels. A list right after a list continues
      // them: "  - b" under "1. a" is a new list for CommonMark but still one level deeper on screen.
      if (n.node.parent?.name === "Document" && !LIST_NODES.has(name)) itemCols.length = 0;
      const heading = /^(?:ATXHeading|SetextHeading)([1-6])$/.exec(name);
      if (heading) {
        const [a, b] = lineSpan(n.from, n.to);
        if (name.startsWith("Setext")) {
          // Setext heading ("Title\n===="): style the text line(s); the underline stays visible (dimmed).
          for (let l = a; l < b; l++)
            out.push({ type: "line", at: startOf(l), cls: `cm-md-h${heading[1]}` });
          out.push({ type: "line", at: startOf(b), cls: "cm-md-setext" });
          return true;
        }
        if (rawSpan(n.from, n.to)) return true;
        out.push({ type: "line", at: startOf(a), cls: `cm-md-h${heading[1]}` });
        n.node.getChildren("HeaderMark").forEach((m, i) => {
          if (i === 0) {
            // Opening sequence: hide "## " including the following space.
            const to = isBlank(text.charAt(m.to)) ? m.to + 1 : m.to;
            if (to > m.from) out.push({ type: "hide", from: m.from, to });
          } else {
            // Closing sequence: hide it with the whitespace before it.
            let from = m.from;
            while (from > n.from && isBlank(text.charAt(from - 1))) from--;
            if (m.to > from) out.push({ type: "hide", from, to: m.to });
          }
        });
        return true;
      }
      if (name === "InlineMath" || name === "BlockMath") {
        // A formula is drawn in place of its source unless a selection touches it (edges included). Never in the
        // frontmatter. A `$$` block is replaced as whole lines, so only one that starts its line is drawn.
        if (opts.math !== true || n.from < mathFrom || touched(n.from, n.to)) return false;
        const marks = n.node.getChildren("MathMark");
        const a = marks[0]?.to ?? n.from;
        const b = marks.length > 1 ? marks[marks.length - 1]!.from : n.to;
        const block = name === "BlockMath";
        const lineFrom = startOf(lineAt(starts, n.from));
        if (block && !/^ {0,3}$/.test(text.slice(lineFrom, n.from))) return false;
        out.push({
          type: "math",
          from: block ? lineFrom : n.from,
          to: n.to,
          tex: text.slice(a, b),
          display: block || a - n.from === 2,
          block,
        });
        return false;
      }
      const inlineKind = INLINE[name];
      if (inlineKind) {
        // Only the element a selection touches shows its markers; nested elements are considered on their own.
        if (!touched(n.from, n.to)) {
          out.push({ type: "mark", from: n.from, to: n.to, cls: inlineKind.cls });
          for (const m of n.node.getChildren(inlineKind.mark))
            if (m.to > m.from) out.push({ type: "hide", from: m.from, to: m.to });
        }
        return name !== "InlineCode";
      }
      if (name === "ListMark") {
        const list = n.node.parent?.parent?.name;
        itemIndent(startOf(lineAt(starts, n.from)), n.from);
        const next = n.node.nextSibling;
        const task = next?.name === "Task" ? next.getChild("TaskMarker") : null;
        if (next && task) {
          // Checkbox item: "- [ ] " becomes one checkbox (raw while a selection touches the marker or the box).
          const end = isBlank(text.charAt(task.to)) ? task.to + 1 : task.to;
          if (touched(n.from, end)) return false;
          const checked = /x/i.test(text.slice(task.from, task.to));
          const from = list === "BulletList" ? n.from : task.from;
          if (list !== "BulletList")
            out.push({ type: "mark", from: n.from, to: n.to, cls: "cm-md-olmark" });
          out.push({ type: "task", from, to: end, checked });
          if (checked && next.to > end)
            out.push({ type: "mark", from: end, to: next.to, cls: "cm-md-task-done" });
          return false;
        }
        // The marker (and the space after it) shows raw only while a selection touches it.
        if (touched(n.from, n.to + 1)) return false;
        if (list === "BulletList") out.push({ type: "bullet", from: n.from, to: n.to });
        else out.push({ type: "mark", from: n.from, to: n.to, cls: "cm-md-olmark" });
        return false;
      }
      if (name === "Paragraph") {
        // Lenient nesting: list item lines that CommonMark folded into this item's paragraph (see the header).
        const item = n.node.parent;
        const mark = item?.name === "ListItem" ? item.getChild("ListMark") : null;
        if (mark) {
          const markCol = columnOf(text.slice(startOf(lineAt(starts, mark.from)), mark.from));
          const [a, b] = lineSpan(n.from, n.to);
          for (let l = a + 1; l <= b; l++) {
            const ls = startOf(l);
            const le = lineEndOf(l);
            const m = ITEM_LINE.exec(text.slice(ls, le));
            if (m && columnOf(m[1] ?? "") > markCol) lenientItem(ls, le, m);
          }
        }
        return true;
      }
      if (name === "FencedCode" || name === "CodeBlock") {
        // Code view: every line gets the code background and keeps its text exactly as typed (no inline
        // rendering inside). Fences are hidden unless a selection touches the block; the info string stays as a
        // small label.
        const [a, b] = lineSpan(n.from, n.to);
        for (let l = a; l <= b; l++) {
          const first = l === a ? " cm-md-codeblock-first" : "";
          const last = l === b ? " cm-md-codeblock-last" : "";
          out.push({ type: "line", at: startOf(l), cls: `cm-md-codeblock${first}${last}` });
        }
        // Inside a quote the block's lines carry their own quote markers; they hide like the others.
        for (const m of n.node.getChildren("QuoteMark")) {
          if (rawSpan(m.from, m.to)) continue;
          const to = isBlank(text.charAt(m.to)) ? m.to + 1 : m.to;
          if (to > m.from) out.push({ type: "hide", from: m.from, to });
        }
        if (name === "FencedCode" && !touched(n.from, n.to)) {
          for (const m of n.node.getChildren("CodeMark"))
            if (m.to > m.from) out.push({ type: "hide", from: m.from, to: m.to });
          for (const info of n.node.getChildren("CodeInfo"))
            if (info.to > info.from)
              out.push({ type: "mark", from: info.from, to: info.to, cls: "cm-md-codeinfo" });
        }
        return false;
      }
      if (name === "Blockquote") {
        // Quote bar on every line; markers hidden except on raw (cursor) lines. Children are still visited.
        const [a, b] = lineSpan(n.from, n.to);
        for (let l = a; l <= b; l++) {
          if (quoteLines.has(l)) continue;
          quoteLines.add(l);
          const first = l === a ? " cm-md-quote-first" : "";
          const last = l === b ? " cm-md-quote-last" : "";
          out.push({ type: "line", at: startOf(l), cls: `cm-md-quote${first}${last}` });
        }
        return true;
      }
      if (name === "QuoteMark") {
        if (rawSpan(n.from, n.to)) return false;
        const to = isBlank(text.charAt(n.to)) ? n.to + 1 : n.to;
        if (to > n.from) out.push({ type: "hide", from: n.from, to });
        return false;
      }
      if (name === "HorizontalRule") {
        // Thematic break: drawn as a rule; the "---" shows while the cursor is on the line.
        if (!rawSpan(n.from, n.to)) {
          out.push({ type: "line", at: startOf(lineAt(starts, n.from)), cls: "cm-md-hr" });
          out.push({ type: "hide", from: n.from, to: n.to });
        }
        return false;
      }
      if (name === "Table") {
        // Table source lines are drawn in a monospace font so the columns line up; the text itself is untouched.
        const [a, b] = lineSpan(n.from, n.to);
        for (let l = a; l <= b; l++)
          out.push({ type: "line", at: startOf(l), cls: "cm-md-tableline" });
        return true;
      }
      if (!outside && (name === "Link" || name === "Autolink" || name === "URL")) return true;
      if (name === "Link") {
        // "[text](url)": the text is drawn as a link, the brackets and the destination hidden. "[text]" alone (a
        // label, a wiki link, "[not a link]") has no destination and stays as typed; so does an empty text, which
        // would vanish. Children are visited: emphasis inside the text still renders.
        const marks = n.node.getChildren("LinkMark");
        const open = marks[0];
        const close = marks[1];
        if (!open || !close || marks.length < 3 || close.from <= open.to) return true;
        if (touched(n.from, n.to)) return true;
        out.push({ type: "hide", from: n.from, to: open.to });
        out.push({ type: "mark", from: open.to, to: close.from, cls: LINK_CLASS });
        out.push({ type: "hide", from: close.from, to: n.to });
        return true;
      }
      if (name === "Autolink") {
        // "<https://...>": the address drawn as a link, the angle brackets hidden.
        const marks = n.node.getChildren("LinkMark");
        const open = marks[0];
        const close = marks[1];
        if (marks.length === 2 && open && close && close.from > open.to && !touched(n.from, n.to)) {
          out.push({ type: "hide", from: open.from, to: open.to });
          out.push({ type: "mark", from: open.to, to: close.from, cls: LINK_CLASS });
          out.push({ type: "hide", from: close.from, to: close.to });
        }
        return false;
      }
      if (name === "URL") {
        // A bare address (GFM autolink). The URL inside a link's destination is hidden with it above.
        const parent = n.node.parent?.name;
        if (
          parent !== "Link" &&
          parent !== "Image" &&
          parent !== "Autolink" &&
          !touched(n.from, n.to)
        )
          out.push({ type: "mark", from: n.from, to: n.to, cls: LINK_CLASS });
        return false;
      }
      if (name === "HTMLBlock" || name === "CommentBlock") return false;
      return true;
    },
  });
  if (labels.length) pushLabels(out, text, selections, labels);
  pushNoteLinks(out, text, selections, links);
  pushStamps(
    out,
    text,
    selections,
    labels.map((l) => l.name),
  );
  pushDateChips(
    out,
    text,
    selections,
    labels.map((l) => l.name),
  );
  return out;
}

/** A defined label as the preview needs it: its name and the colour role (a CSS class suffix). */
export interface LabelStyle {
  name: string;
  color: string;
  /** A label of this note only (its frontmatter `labels` key, FORMAT.md 6.2): drawn with a dashed outline. */
  local?: boolean;
}

/**
 * Label chips (FORMAT.md 6.2): `[name]` of a defined label becomes a coloured chip with the brackets hidden; a
 * resolved one (`~~[name]~~`) is a struck chip. Raw (brackets shown, still coloured) while a selection touches the
 * label or its `~~` pair. Only the note body is scanned, never the frontmatter.
 */
function pushLabels(
  out: InlineSpec[],
  text: string,
  selections: readonly SelRange[],
  labels: readonly LabelStyle[],
): void {
  if (!text.includes("[")) return;
  const body = parseNote(text).source.body;
  const start = text.length - body.length;
  const color = new Map(labels.map((l) => [l.name, l.color]));
  const local = new Set(labels.filter((l) => l.local).map((l) => l.name));
  for (const m of findLabelMatches(body, [...color.keys()])) {
    const from = start + m.from;
    const to = start + m.to;
    const aFrom = start + (m.wrap?.from ?? m.from);
    const aTo = start + (m.wrap?.to ?? m.to);
    // A selection of exactly the whole chip (its `~~` pair and stamp included) is the chip selected as an object: it
    // stays drawn as a chip instead of showing its brackets.
    const ext = labelExtentOf(m);
    const selected = selections.some((s) => s.from === start + ext.from && s.to === start + ext.to);
    const raw = !selected && selections.some((s) => touches(s, aFrom, aTo));
    const base = `cm-md-label cm-md-label-${color.get(m.name) ?? "gray"}${local.has(m.name) ? " cm-md-label-local" : ""}${m.resolved ? " cm-md-label-done" : ""}`;
    if (raw) {
      out.push({ type: "mark", from, to, cls: `${base} cm-md-label-raw` });
    } else {
      out.push({ type: "mark", from, to, cls: base });
      out.push({ type: "hide", from, to: from + 1 });
      out.push({ type: "hide", from: to - 1, to });
    }
  }
}
