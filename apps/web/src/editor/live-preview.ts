// Live-preview MODEL ("Formatted" mode): pure (no DOM, no CodeMirror view), unit-testable. Computes WHAT to
// decorate from the text, its syntax tree and the selection ranges; cm-extensions.ts turns the specs into
// CodeMirror decorations. The text itself is never changed.
//
//   * Emphasis, strong, ~~strike~~, inline code and list markers are rendered (markers hidden) unless a selection
//     touches that element (edges included, so typing at an end keeps it raw); a heading shows its "## " while a
//     selection is on its line.
//   * "> text" lines render with a quote bar; fenced/indented code blocks get a code view (fences hidden unless
//     the selection is inside the block); task items "- [ ]" become checkboxes.
//   * Empty selection list = editor not focused: everything renders.
import type { Tree } from "@lezer/common";
import { findLabelMatches, parseNote } from "@postapad/core";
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
  | { type: "line"; at: number; cls: string };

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
): InlineSpec[] {
  const starts = lineStarts(text);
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
  const quoteLines = new Set<number>();
  tree.iterate({
    enter(n) {
      const name = n.name;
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
    const base = `cm-md-label cm-md-label-${color.get(m.name) ?? "gray"}${m.resolved ? " cm-md-label-done" : ""}`;
    if (raw) {
      out.push({ type: "mark", from, to, cls: `${base} cm-md-label-raw` });
    } else {
      out.push({ type: "mark", from, to, cls: base });
      out.push({ type: "hide", from, to: from + 1 });
      out.push({ type: "hide", from: to - 1, to });
    }
  }
}
