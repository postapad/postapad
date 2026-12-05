// Links in full mode: which link (if any) is under a click. Pure on EditorState (no DOM), looked up when the click
// happens, so rendering a note never scans it for links. A note link is `[[ID|text]]` / `[[title]]`; an outside
// link is a Markdown link, an autolink or a bare URL. Anything inside code, a table or an image alone is not a link.
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { findLinks, isOpenableUrl, type NoteLinkTarget } from "@postapad/core";

export type LinkHit = { kind: "note"; target: NoteLinkTarget } | { kind: "url"; url: string };

const NOT_LINK_CONTEXT = new Set([
  "InlineCode",
  "FencedCode",
  "CodeBlock",
  "HTMLBlock",
  "HTMLTag",
  "CommentBlock",
  "Table",
]);
const URL_NODES = new Set(["Link", "Autolink", "URL"]);

/**
 * The link at `pos`. `edge` also accepts a position at either end of the link (the click landed on the link's own
 * element); without it only positions strictly inside count, so a click just past a link never opens it.
 */
export function linkAt(state: EditorState, pos: number, edge: boolean): LinkHit | null {
  const inside = (from: number, to: number) =>
    edge ? from <= pos && pos <= to : from < pos && pos < to;
  let outer: { from: number; to: number } | null = null;
  for (let n = syntaxTree(state).resolveInner(pos, 0); ;) {
    if (NOT_LINK_CONTEXT.has(n.name)) return null;
    if (URL_NODES.has(n.name) && !outer && !(n.name === "URL" && n.parent?.name === "Link"))
      outer = { from: n.from, to: n.to };
    const up = n.parent;
    if (!up) break;
    n = up;
  }
  const line = state.doc.lineAt(pos);
  const notes = line.text.includes("[[") ? findLinks(line.text).notes : [];
  for (const l of notes)
    if (inside(line.from + l.from, line.from + l.to)) return { kind: "note", target: l.target };
  if (!outer || !inside(outer.from, outer.to)) return null;
  const hit = findLinks(state.sliceDoc(outer.from, outer.to)).urls[0];
  if (!hit || hit.from !== 0 || hit.image || !hit.openable || !isOpenableUrl(hit.url)) return null;
  return { kind: "url", url: hit.url };
}
