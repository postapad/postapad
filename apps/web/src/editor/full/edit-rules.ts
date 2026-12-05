// Full-mode edit rules (PROTOTYPE from the full-WYSIWYG study, not wired into the app editor): pure functions that
// make hidden syntax behave like rich text. Only the dev prototype page (spikes/wysiwyg) uses them. The documented,
// tested rule set replaces this file before full mode applies any of them.
import type { Tree } from "@lezer/common";
import { markdownParser } from "../markdown";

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
