// Full-WYSIWYG view MODEL ("Full" mode): pure (no DOM, no CodeMirror view), unit-testable. The stored text is the
// document, exactly as in the other modes; full mode only changes what is drawn (full-extension.ts turns the specs
// into decorations). The text itself is never changed by the view.
//
//   * Every Markdown marker of the note body is hidden whatever the selection: the Formatted-mode model with no
//     selection (everything rendered), plus links, autolinks, escapes, setext underlines and hard-break
//     backslashes.
//   * The locked prefix (BOM + frontmatter) is not rendered as Markdown: its lines are shown as dimmed metadata.
//   * Tables become one block widget (cells edited through table.ts, one minimal change per cell edit).
//   * Hidden ranges and widgets are atomic: the caret never stops inside a marker.
import type { Tree } from "@lezer/common";
import { splitNoteSource } from "@postapad/core";
import { computeLivePreview, lineStarts, type InlineSpec, type LabelStyle } from "../live-preview";
import { markdownParser } from "../markdown";
import { parseTable, type TableModel } from "./table";

export type FullSpec = InlineSpec | { type: "table"; model: TableModel };

/** Line class of the frontmatter lines in full mode. */
export const META_LINE_CLASS = "cm-full-meta";

/** Where the note body starts in `text` (after the BOM and the frontmatter; 0 when there is none). */
export function bodyStart(text: string): number {
  return text.length - splitNoteSource(text).body.length;
}

/** The full-mode view of `text`. Never depends on the selection, so the caret never reveals syntax. */
export function computeFullPreview(
  text: string,
  tree: Tree = markdownParser.parse(text),
  labels: readonly LabelStyle[] = [],
): FullSpec[] {
  const body = bodyStart(text);
  const tables: TableModel[] = [];
  const extra: FullSpec[] = [];
  tree.iterate({
    from: body,
    enter(n) {
      if (n.to <= body && n.name !== "Document") return false;
      switch (n.name) {
        case "Table":
          if (n.from >= body) tables.push(parseTable(text, n.from, n.to));
          return false;
        case "Link":
        case "Image": {
          // "[text](url "title")": keep the text, hide the brackets and the destination.
          const marks = n.node.getChildren("LinkMark");
          const open = marks[0];
          const close = marks[1];
          if (!open || !close) return false;
          // "[text]" alone (a label, "[not a link]", a wiki link) has no destination: it stays as typed.
          if (marks.length < 3) return true;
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
  // Formatted-mode rendering with no selection = every element rendered; table rows are left to the widget and
  // the prefix to the metadata lines.
  // Tables come in document order and never overlap: only the last one starting before `pos` can contain it (a
  // binary search, so a long note with many tables stays linear).
  const lastBefore = (pos: number): TableModel | undefined => {
    let lo = 0;
    let hi = tables.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tables[mid]!.from < pos) lo = mid + 1;
      else hi = mid;
    }
    return tables[lo - 1];
  };
  const inTable = (from: number, to: number) => (lastBefore(to)?.to ?? -1) > from;
  const lineInTable = (at: number) => (lastBefore(at + 1)?.to ?? -1) > at;
  const keep = (s: FullSpec) =>
    s.type === "table" ||
    (s.type === "line"
      ? s.at >= body && !lineInTable(s.at)
      : s.from >= body && !inTable(s.from, s.to));
  const out: FullSpec[] = [];
  if (body > 0)
    for (const at of lineStarts(text)) {
      if (at >= body) break;
      out.push({ type: "line", at, cls: META_LINE_CLASS });
    }
  for (const s of computeLivePreview(text, [], tree, labels)) if (keep(s)) out.push(s);
  for (const s of extra) if (keep(s)) out.push(s);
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
