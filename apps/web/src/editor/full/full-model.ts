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
import {
  computeLivePreview,
  lineAt,
  lineStarts,
  type InlineSpec,
  type LabelStyle,
} from "../live-preview";
import { markdownParser } from "../markdown";
import type { LinkResolver } from "../links/link-resolver";
import { parseTable, type TableModel } from "./table";

export type FullSpec =
  | InlineSpec
  | { type: "table"; model: TableModel }
  /** A thematic break: the whole line [from, to) is replaced by a rule widget. */
  | { type: "rule"; from: number; to: number }
  /** An image without alt text: [from, to) is replaced by a placeholder label (nothing is fetched). */
  | { type: "image"; from: number; to: number };

/** Line class of a quote line; the digit is the nesting depth (4 stands for 4 and deeper). */
export const QUOTE_LINE_CLASS = "cm-full-q";
/** Line class of an empty line (paragraph gap). */
export const BLANK_LINE_CLASS = "cm-full-blank";
/** Mark class of an image's alt text. */
export const IMAGE_ALT_CLASS = "cm-full-image";

/** Line class of the frontmatter lines in full mode. */
export const META_LINE_CLASS = "cm-full-meta";

/** Where the note body starts in `text` (after the BOM and the frontmatter; 0 when there is none). */
export function bodyStart(text: string): number {
  return text.length - splitNoteSource(text).body.length;
}

const DROPPED_LINE = /^cm-md-(?:codeblock|setext|hr)/;
/** Heading line classes, dropped for a setext heading whose `-` underline is still being typed. */
const HEADING_LINE = /^cm-md-(?:h[1-6]|setext)$/;

/** The full-mode view of `text`. Never depends on the selection, so the caret never reveals syntax. */
export function computeFullPreview(
  text: string,
  tree: Tree = markdownParser.parse(text),
  labels: readonly LabelStyle[] = [],
  links?: LinkResolver,
  opts: {
    math?: boolean;
    revealed?: { from: number; to: number } | null;
    /**
     * Line start of a lone `-` the user is typing (E-6, full-extension.ts typingDashField): when it is the
     * underline of a setext heading, that heading is drawn as its paragraph and the `-` line as typed, so a list
     * being started under a paragraph does not turn the paragraph into a heading and hide the line.
     */
    typingDash?: number | null;
  } = {},
): FullSpec[] {
  const body = bodyStart(text);
  const starts = lineStarts(text);
  const lineEnd = (l: number) => (l + 1 < starts.length ? starts[l + 1]! - 1 : text.length);
  const tables: TableModel[] = [];
  const extra: FullSpec[] = [];
  /** Quote nesting depth per line (the innermost quote seen last wins). */
  const quoteDepth = new Map<number, number>();
  let depth = 0;
  /** Block ranges as [first line, last line]: code blocks (their blank lines stay as typed). */
  const codeLines: [number, number][] = [];
  /** Line starts whose Formatted-mode line class is dropped here, and the rule ranges that replace a hide. */
  const dropLines = new Set<number>();
  const ruleHides = new Set<number>();
  /** Line starts of a setext heading drawn as its paragraph (its `-` underline is being typed). */
  const plainLines = new Set<number>();
  tree.iterate({
    from: body,
    leave(n) {
      if (n.name === "Blockquote") depth--;
    },
    enter(n) {
      if (n.to <= body && n.name !== "Document") return false;
      switch (n.name) {
        case "Blockquote": {
          depth++;
          const a = lineAt(starts, n.from);
          const b = lineAt(starts, Math.max(n.from, n.to - 1));
          for (let l = a; l <= b; l++) quoteDepth.set(l, depth);
          return true;
        }
        case "HorizontalRule": {
          const l = lineAt(starts, n.from);
          const at = starts[l]!;
          // Only a rule on a line of its own (up to 3 spaces of indent) becomes a widget; one inside a quote or
          // list item keeps its Formatted-mode look.
          if (n.from >= body && /^ {0,3}$/.test(text.slice(at, n.from))) {
            extra.push({ type: "rule", from: at, to: lineEnd(l) });
            dropLines.add(at);
            ruleHides.add(n.from);
          }
          return false;
        }
        case "Table":
          if (n.from >= body) tables.push(parseTable(text, n.from, n.to));
          return false;
        case "Image": {
          const marks = n.node.getChildren("LinkMark");
          const open = marks[0];
          const close = marks[1];
          if (!open || !close) return false;
          if (marks.length < 3) return true;
          // "![alt](url)": the alt text stays (a placeholder box, nothing is fetched); an empty alt is replaced
          // by a generic placeholder.
          if (close.from === open.to) extra.push({ type: "image", from: n.from, to: n.to });
          else {
            extra.push({ type: "hide", from: n.from, to: open.to });
            extra.push({ type: "mark", from: open.to, to: close.from, cls: IMAGE_ALT_CLASS });
            extra.push({ type: "hide", from: close.from, to: n.to });
          }
          return false;
        }
        case "Link": {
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
        case "URL": {
          // A bare address (GFM autolink) is drawn as a link too; the URL of a link or image destination is not.
          const parent = n.node.parent?.name;
          if (parent !== "Link" && parent !== "Image" && parent !== "Autolink")
            extra.push({ type: "mark", from: n.from, to: n.to, cls: "cm-md-link" });
          return false;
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
          if (
            under &&
            n.name === "SetextHeading2" &&
            starts[lineAt(starts, under.from)] === opts.typingDash
          ) {
            // Not a heading while its underline is being typed: paragraph lines, the `-` line shown as typed.
            for (let l = lineAt(starts, n.from); l <= lineAt(starts, under.from); l++)
              plainLines.add(starts[l]!);
            return true;
          }
          if (under) {
            // Collapse the underline line: from the end of the title line to the end of the underline line.
            const l = lineAt(starts, under.from);
            const at = starts[l]!;
            if (l > 0 && at - 1 >= body) {
              extra.push({ type: "hide", from: at - 1, to: lineEnd(l) });
              dropLines.add(at);
            } else extra.push({ type: "hide", from: under.from, to: under.to });
          }
          return true;
        }
        case "FencedCode":
        case "CodeBlock": {
          const a = lineAt(starts, n.from);
          const b = lineAt(starts, Math.max(n.from, n.to - 1));
          codeLines.push([a, b]);
          if (n.name === "FencedCode") {
            // Collapse the fence lines (an opening fence with an info string stays as a label line; an empty
            // block keeps its fences so the caret has somewhere to be).
            const marks = n.node.getChildren("CodeMark");
            const closed = marks.length >= 2 && lineAt(starts, marks[marks.length - 1]!.from) === b;
            const first = a + 1;
            const last = closed ? b - 1 : b;
            // Only blanks and quote markers may precede a fence on its line.
            const plain = (from: number, to: number) =>
              /^[ \t]*(?:>[ \t]?)*[ \t]*$/.test(text.slice(from, to));
            if (
              last >= first &&
              n.from >= body &&
              marks.length > 0 &&
              plain(starts[a]!, marks[0]!.from) &&
              (!closed || plain(starts[b]!, marks[marks.length - 1]!.from))
            ) {
              const hasInfo = n.node.getChild("CodeInfo") !== null;
              if (!hasInfo) {
                extra.push({ type: "hide", from: starts[a]!, to: starts[first]! });
              }
              if (closed) {
                extra.push({ type: "hide", from: lineEnd(last), to: lineEnd(b) });
                dropLines.add(starts[b]!);
                extra.push({ type: "line", at: starts[last]!, cls: "cm-md-codeblock-last" });
              }
            }
          }
          return false;
        }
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
  // Math is drawn whatever the caret does; the one formula being edited (clicked) shows its source.
  const reveal = opts.revealed ?? null;
  for (const s of computeLivePreview(text, [], tree, labels, links, {
    outsideLinks: false,
    ...(opts.math === true ? { math: true } : {}),
  })) {
    if (!keep(s)) continue;
    if (s.type === "math" && reveal && s.from <= reveal.to && s.to >= reveal.from) continue;
    // Replaced by this model: Formatted-mode line classes of collapsed lines, the rule's rendering.
    if (s.type === "line" && dropLines.has(s.at) && DROPPED_LINE.test(s.cls)) continue;
    if (s.type === "hide" && ruleHides.has(s.from)) continue;
    if (s.type === "line" && plainLines.has(s.at) && HEADING_LINE.test(s.cls)) continue;
    out.push(s);
  }
  for (const s of extra) if (keep(s)) out.push(s);
  // Quote bars per nesting level.
  for (const [l, d] of quoteDepth) {
    const at = starts[l]!;
    if (at >= body && !lineInTable(at))
      out.push({ type: "line", at, cls: `${QUOTE_LINE_CLASS}${Math.min(d, 4)}` });
  }
  // Blank lines (outside code blocks and tables): an empty line is a paragraph gap.
  let c = 0;
  for (let l = lineAt(starts, body); l < starts.length; l++) {
    const at = starts[l]!;
    if (at < body || lineEnd(l) > at) continue;
    while (c < codeLines.length && codeLines[c]![1] < l) c++;
    const code = codeLines[c];
    if (code && code[0] <= l && l <= code[1]) continue;
    if (!lineInTable(at) && !quoteDepth.has(l))
      out.push({ type: "line", at, cls: BLANK_LINE_CLASS });
  }
  for (const model of tables) out.push({ type: "table", model });
  return out;
}

/** Ranges the caret must skip (hidden markers and replaced widgets), sorted and merged. */
export function atomicRanges(specs: readonly FullSpec[]): { from: number; to: number }[] {
  const r: { from: number; to: number }[] = [];
  for (const s of specs) {
    if (
      s.type === "hide" ||
      s.type === "bullet" ||
      s.type === "task" ||
      s.type === "chiptext" ||
      s.type === "math"
    )
      r.push({ from: s.from, to: s.to });
    else if (s.type === "rule" || s.type === "image") r.push({ from: s.from, to: s.to });
    else if (s.type === "table") r.push({ from: s.model.from, to: s.model.to });
  }
  r.sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: { from: number; to: number }[] = [];
  for (const x of r) {
    const last = merged[merged.length - 1];
    if (last && x.from <= last.to) last.to = Math.max(last.to, x.to);
    else if (x.to > x.from) merged.push({ ...x });
  }
  return merged;
}
