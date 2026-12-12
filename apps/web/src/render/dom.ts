// Read-only Markdown renderer, step 2: the plain tree (tree.ts) as DOM. createElement and textContent only, never
// innerHTML. No element loads anything (no img, no network). Outside links are never followed by the
// browser: a click goes to the host, which opens them in a new tab.
import { markdownToTree, type RenderAction, type RenderNode, type RenderOptions } from "./tree";
import { typesetMath } from "../math/typeset";
import "./render.css";

const TAGS = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "em",
  "strong",
  "del",
  "code",
  "pre",
  "br",
  "hr",
  "a",
  "span",
  "ul",
  "ol",
  "li",
  "blockquote",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
]);

/** What clicking does: the host decides (open a note, open an address, write a checkbox back). */
export interface RenderHost {
  onAction?(action: RenderAction, event: Event): void;
}

export function buildDom(
  doc: Document,
  nodes: readonly RenderNode[],
  host: RenderHost = {},
): DocumentFragment {
  const frag = doc.createDocumentFragment();
  const add = (parent: Node, n: RenderNode): void => {
    if (n.t === "text") {
      parent.appendChild(doc.createTextNode(n.v));
      return;
    }
    const e = doc.createElement(TAGS.has(n.tag) ? n.tag : "span");
    if (n.cls) e.className = n.cls;
    if (n.attrs) for (const [k, v] of Object.entries(n.attrs)) e.setAttribute(k, v);
    for (const k of n.kids) add(e, k);
    const action = n.action;
    if (action) {
      e.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        host.onAction?.(action, ev);
      });
      if (action.kind !== "task") e.setAttribute("tabindex", "0");
      if (action.kind === "task" || action.kind === "label") e.classList.add("pr-clickable");
      if (action.kind === "note") e.setAttribute("role", "link");
    }
    parent.appendChild(e);
    // Math: the source text stays until KaTeX (a lazy chunk) has drawn the formula.
    if (e.hasAttribute("data-math")) typesetMath(e);
  };
  for (const n of nodes) add(frag, n);
  return frag;
}

/** Markdown `src` as a read-only fragment. */
export function renderMarkdown(
  doc: Document,
  src: string,
  opts: RenderOptions = {},
  host: RenderHost = {},
): DocumentFragment {
  return buildDom(doc, markdownToTree(src, opts), host);
}
