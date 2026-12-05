// Inline Markdown of a table cell, drawn when the cell is not being edited (raw text while it has focus). Pure parse
// (testable without a DOM) plus a DOM builder that only uses createElement / text nodes, never innerHTML.
// Covers code spans, strong, emphasis, strikethrough, links (drawn as text, never navigating) and backslash escapes;
// anything unmatched stays literal.

export type Inline =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "strong" | "em" | "del"; children: Inline[] }
  | { type: "link"; url: string; children: Inline[] };

const ESCAPABLE = "\\`*_{}[]()#+-.!|~<>";
const isWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);

/** Index of the closing `delim` for an opening that ends at `from`, or -1 (content may not touch whitespace). */
function findClose(s: string, from: number, delim: string): number {
  if (isSpace(s[from])) return -1;
  for (let i = from; i < s.length; i++) {
    const ch = s.charAt(i);
    if (ch === "\\") i++;
    else if (ch === "`") {
      // A code span inside the content hides its delimiters.
      const run = /^`+/.exec(s.slice(i))![0];
      const end = s.indexOf(run, i + run.length);
      if (end < 0) i += run.length - 1;
      else i = end + run.length - 1;
    } else if (s.startsWith(delim, i) && i > from && !isSpace(s[i - 1])) {
      return i;
    }
  }
  return -1;
}

export function parseInline(s: string): Inline[] {
  const out: Inline[] = [];
  let buf = "";
  const flush = () => {
    if (buf) out.push({ type: "text", text: buf });
    buf = "";
  };
  let i = 0;
  while (i < s.length) {
    const ch = s.charAt(i);
    if (ch === "\\" && i + 1 < s.length && ESCAPABLE.includes(s.charAt(i + 1))) {
      buf += s.charAt(i + 1);
      i += 2;
      continue;
    }
    if (ch === "`") {
      const run = /^`+/.exec(s.slice(i))![0];
      const end = s.indexOf(run, i + run.length);
      if (end > i + run.length && s.charAt(end + run.length) !== "`") {
        flush();
        const raw = s.slice(i + run.length, end);
        out.push({
          type: "code",
          text: raw.length > 2 && raw.startsWith(" ") && raw.endsWith(" ") ? raw.slice(1, -1) : raw,
        });
        i = end + run.length;
        continue;
      }
      buf += run;
      i += run.length;
      continue;
    }
    const pair: Array<[string, "strong" | "em" | "del"]> = [
      ["**", "strong"],
      ["__", "strong"],
      ["~~", "del"],
      ["*", "em"],
      ["_", "em"],
    ];
    let matched = false;
    for (const [delim, type] of pair) {
      if (!s.startsWith(delim, i)) continue;
      // `_` only opens at a word edge, so snake_case stays literal.
      if (delim.startsWith("_") && isWord(s[i - 1])) continue;
      const close = findClose(s, i + delim.length, delim);
      if (close < 0) continue;
      if (delim.startsWith("_") && isWord(s[close + delim.length])) continue;
      flush();
      out.push({ type, children: parseInline(s.slice(i + delim.length, close)) });
      i = close + delim.length;
      matched = true;
      break;
    }
    if (matched) continue;
    if (ch === "[") {
      const m = /^\[([^\]]+)\]\(([^)\s]*)(?:\s+"[^"]*")?\)/.exec(s.slice(i));
      if (m) {
        flush();
        out.push({ type: "link", url: m[2] ?? "", children: parseInline(m[1] ?? "") });
        i += m[0].length;
        continue;
      }
    }
    buf += ch;
    i++;
  }
  flush();
  return out;
}

/** True when drawing `s` shows exactly its own characters (nothing hidden, nothing styled). */
export function isPlainInline(nodes: readonly Inline[], s: string): boolean {
  const first = nodes[0];
  return nodes.length === 0 || (nodes.length === 1 && first?.type === "text" && first.text === s);
}

const TAG = { strong: "strong", em: "em", del: "del" } as const;

/** Append the DOM of `nodes` to `parent`. */
export function renderInline(parent: HTMLElement, nodes: readonly Inline[]): void {
  const doc = parent.ownerDocument;
  for (const n of nodes) {
    if (n.type === "text") parent.appendChild(doc.createTextNode(n.text));
    else if (n.type === "code") {
      const el = doc.createElement("code");
      el.textContent = n.text;
      parent.appendChild(el);
    } else if (n.type === "link") {
      // Not an anchor: a link in a note never navigates the app window.
      const el = doc.createElement("span");
      el.className = "cm-md-link";
      el.title = n.url;
      renderInline(el, n.children);
      parent.appendChild(el);
    } else {
      const el = doc.createElement(TAG[n.type]);
      renderInline(el, n.children);
      parent.appendChild(el);
    }
  }
}
