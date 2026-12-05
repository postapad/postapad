// Full-WYSIWYG view MODEL on CodeMirror (prototype, not wired into the app): pure, unit-testable. The stored text
// is the document, exactly as in the other modes; "full" only changes what is drawn and how keys behave.
//
//   * Every Markdown marker is hidden regardless of the selection: the Formatted-mode model with no selection
//     (everything rendered), plus links, autolinks, escapes, setext underlines and hard-break backslashes.
//   * Tables become one block widget (cells edited through table.ts, one minimal change per cell edit).
//   * Hidden ranges are atomic: the caret never stops inside a marker.
//   * Editing rules that make hidden syntax behave like rich text (caret side at a mark edge, Backspace at the
//     start of a block, removal of a mark whose text was deleted) are pure functions below.
import type { Tree } from "@lezer/common";
import { computeLivePreview, type InlineSpec, type LabelStyle } from "../live-preview";
import { markdownParser } from "../markdown";
import { parseTable, type TableModel } from "./table";

export type FullSpec = InlineSpec | { type: "table"; model: TableModel };

/** The full-mode view of `text`. Never depends on the selection, so the caret never reveals syntax. */
export function computeFullPreview(
  text: string,
  tree: Tree = markdownParser.parse(text),
  labels: readonly LabelStyle[] = [],
): FullSpec[] {
  const tables: TableModel[] = [];
  const extra: FullSpec[] = [];
  tree.iterate({
    enter(n) {
      switch (n.name) {
        case "Table":
          tables.push(parseTable(text, n.from, n.to));
          return false;
        case "Link":
        case "Image": {
          // "[text](url "title")": keep the text, hide the brackets and the destination.
          const marks = n.node.getChildren("LinkMark");
          const open = marks[0];
          const close = marks[1];
          if (!open || !close) return false;
          extra.push({ type: "hide", from: n.from, to: open.to });
          extra.push({ type: "mark", from: open.to, to: close.from, cls: "cm-md-link" });
          extra.push({ type: "hide", from: close.from, to: n.to });
          return true;
        }
        case "Autolink": {
          const marks = n.node.getChildren("LinkMark");
          if (marks.length === 2) {
            extra.push({ type: "hide", from: marks[0]!.from, to: marks[0]!.to });
            extra.push({ type: "mark", from: marks[0]!.to, to: marks[1]!.from, cls: "cm-md-link" });
            extra.push({ type: "hide", from: marks[1]!.from, to: marks[1]!.to });
          }
          return false;
        }
        case "Escape":
          // "\*" shows "*": hide the backslash only.
          extra.push({ type: "hide", from: n.from, to: n.from + 1 });
          return false;
        case "HardBreak":
          if (text.charAt(n.from) === "\\")
            extra.push({ type: "hide", from: n.from, to: n.from + 1 });
          return false;
        case "SetextHeading1":
        case "SetextHeading2": {
          const under = n.node.getChild("HeaderMark");
          if (under) extra.push({ type: "hide", from: under.from, to: under.to });
          return true;
        }
        case "FencedCode":
        case "CodeBlock":
        case "HTMLBlock":
        case "CommentBlock":
          return false;
      }
      return true;
    },
  });
  // Formatted-mode rendering with no selection = every element rendered; table rows are left to the widget.
  const inTable = (from: number, to: number) => tables.some((t) => from < t.to && to > t.from);
  const lineInTable = (at: number) => tables.some((t) => at >= t.from && at < t.to);
  const base = computeLivePreview(text, [], tree, labels).filter((s) =>
    s.type === "line" ? !lineInTable(s.at) : !inTable(s.from, s.to),
  );
  const out: FullSpec[] = [
    ...base,
    ...extra.filter((s) => !("from" in s) || !inTable(s.from, s.to)),
  ];
  for (const model of tables) out.push({ type: "table", model });
  return out;
}

/** Ranges the caret must skip (hidden markers and replaced widgets), sorted and merged. */
export function atomicRanges(specs: readonly FullSpec[]): Array<{ from: number; to: number }> {
  const r: Array<{ from: number; to: number }> = [];
  for (const s of specs) {
    if (s.type === "hide" || s.type === "bullet" || s.type === "task")
      r.push({ from: s.from, to: s.to });
    else if (s.type === "table") r.push({ from: s.model.from, to: s.model.to });
  }
  r.sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: Array<{ from: number; to: number }> = [];
  for (const x of r) {
    const last = merged[merged.length - 1];
    if (last && x.from <= last.to) last.to = Math.max(last.to, x.to);
    else if (x.to > x.from) merged.push({ ...x });
  }
  return merged;
}

/** Inline elements whose end is "inclusive" (typing at the end continues the format), like rich-text editors. */
const INCLUSIVE = new Set(["Emphasis", "StrongEmphasis", "Strikethrough"]);
const MARK_OF: Record<string, string> = {
  Emphasis: "EmphasisMark",
  StrongEmphasis: "EmphasisMark",
  Strikethrough: "StrikethroughMark",
};

/**
 * Where typed text goes when the caret is at `pos`. Positions on both sides of a hidden closing marker look the
 * same on screen; rich-text editors continue the format there, so the insertion point moves INSIDE an inclusive
 * element's closing marker unless `exit` is set (the user turned the format off, or pressed ArrowRight at the
 * edge). Code spans and links are not inclusive (as in most rich-text editors).
 */
export function insertionPoint(text: string, pos: number, exit: boolean, tree?: Tree): number {
  if (exit) return pos;
  let target = pos;
  (tree ?? markdownParser.parse(text)).iterate({
    from: Math.max(0, pos - 1),
    to: pos,
    enter(n) {
      if (!INCLUSIVE.has(n.name) || n.to !== pos) return true;
      const marks = n.node.getChildren(MARK_OF[n.name]!);
      const close = marks[marks.length - 1];
      if (close && close.to === pos && close.from > (marks[0]?.to ?? 0))
        target = Math.min(target, close.from);
      return true;
    },
  });
  return target;
}

/**
 * Backspace at the start of a block's visible text removes the block's hidden prefix (heading "## ", quote "> ",
 * list marker "- " or "1. ", task "- [ ] "), turning it into a plain paragraph line, as in rich-text editors.
 * Returns the change, or null when the key should do its normal thing.
 */
export function backspaceBlockPrefix(
  text: string,
  pos: number,
): { from: number; to: number; insert: string } | null {
  const lineStart = text.lastIndexOf("\n", pos - 1) + 1;
  const before = text.slice(lineStart, pos);
  // Innermost prefix first: a task box, a list marker, a heading, a quote marker (one level).
  const patterns: RegExp[] = [
    /^([ \t]*(?:>[ \t]?)*[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)\[[ xX]\][ \t]$/, // task box -> plain list item
    /^([ \t]*(?:>[ \t]?)*)[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+$/, // list marker (indentation kept)
    /^([ \t]*(?:>[ \t]?)*)#{1,6}[ \t]+$/, // ATX heading
    /^((?:[ \t]*>[ \t]?)*)[ \t]*>[ \t]?$/, // one quote level
  ];
  for (const re of patterns) {
    const m = re.exec(before);
    if (!m) continue;
    const keep = m[1] ?? "";
    // A list item loses its marker but keeps its indentation (it becomes a continuation paragraph).
    return { from: lineStart + keep.length, to: pos, insert: "" };
  }
  return null;
}

/**
 * After a deletion, an inline element whose text became empty ("****", "~~~~", "**" "**") is removed entirely,
 * as deleting the last bold character removes the bold in rich-text editors. Returns the range of the empty
 * element around `pos`, or null. Without it the leftover markers would render as literal text (or "****" as a
 * thematic break).
 */
export function emptyMarkAround(text: string, pos: number): { from: number; to: number } | null {
  for (const m of ["***", "**", "~~", "__", "*", "_", "~"]) {
    if (pos < m.length) continue;
    if (text.slice(pos - m.length, pos) === m && text.slice(pos, pos + m.length) === m) {
      const from = pos - m.length;
      const to = pos + m.length;
      const prev = text.charAt(from - 1);
      const next = text.charAt(to);
      // Not part of a longer run of the same character (e.g. "*****" or a thematic break line).
      if (prev === m[0] || next === m[0]) continue;
      return { from, to };
    }
  }
  return null;
}
