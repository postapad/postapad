// Read-only Markdown renderer, step 1: Markdown text -> a small plain-data tree (no DOM, unit-tested). The DOM
// builder (dom.ts) turns the tree into elements with createElement and textContent only, so no note text ever
// reaches innerHTML. The same renderer serves the editor's embedded-note widget, printing and, later, the
// board. It draws what the Markdown says; it never changes or stores text.
//
// Draws: headings, paragraphs, emphasis, strikethrough, code, lists, task items, block quotes, tables, rules, links
// (outside links carry their address and are opened by the host, never by navigation), note links and note embeds
// that were not expanded (as chips), attachment embeds (as name chips), defined labels (as chips). Images never
// load: they show as a chip with their description (no network).
import type { SyntaxNode } from "@lezer/common";
import {
  findEmbeds,
  findLabelMatches,
  findLinks,
  isOpenableUrl,
  type NoteLinkTarget,
} from "@postapad/core";
import { markdownParser, markdownParserNoMath } from "../editor/markdown";

/** What clicking an element asks the host to do. */
export type RenderAction =
  | { kind: "note"; target: NoteLinkTarget; anchor: string | null }
  | { kind: "url"; url: string }
  | { kind: "task"; offset: number; checked: boolean }
  | { kind: "label"; name: string };

export type RenderNode =
  | { t: "text"; v: string }
  | {
      t: "el";
      tag: string;
      cls?: string;
      attrs?: Record<string, string>;
      kids: RenderNode[];
      action?: RenderAction;
    };

/** What the host knows that the text alone does not say. */
export interface RenderOptions {
  /** Names of the defined labels: `[name]` is drawn as a chip. */
  labels?: readonly string[];
  /** The state of a note link (`ok`, `missing`, `trashed`, `ambiguous`), for the chip's class. */
  linkState?: (target: NoteLinkTarget) => string;
  /** The current title of the note an id link without text points at. */
  linkTitle?: (target: NoteLinkTarget) => string | null;
  /** Task checkboxes and label chips get a click action (the host writes the change back). Default: plain. */
  tasksClickable?: boolean;
  /** Draw `$x$` / `$$x$$` as math (default off here; the app host passes the setting). */
  math?: boolean;
}

interface Span {
  from: number;
  to: number;
  make(): RenderNode;
}

const el = (
  tag: string,
  kids: RenderNode[] = [],
  cls?: string,
  extra?: Partial<Extract<RenderNode, { t: "el" }>>,
): RenderNode => ({ t: "el", tag, kids, ...(cls ? { cls } : {}), ...extra });
const text = (v: string): RenderNode => ({ t: "text", v });

/**
 * A math span: the source stays as its text (shown until the formula is drawn, and when it cannot be); the DOM
 * builder marks it with `data-math` / `data-tex` and render/typeset draws it.
 */
function mathNode(source: string, tex: string, display: boolean, block = false): RenderNode {
  return el(block ? "p" : "span", [text(source)], block ? "pr-math pr-math-block" : "pr-math", {
    attrs: { "data-math": display ? "display" : "inline", "data-tex": tex },
  });
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/** Decodes the few entities a note usually holds; any other stays as written. */
function decodeEntity(raw: string): string {
  const m = /^&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]+));$/.exec(raw);
  if (!m) return raw;
  if (m[3] !== undefined) return ENTITIES[m[3]] ?? raw;
  const cp = m[1] !== undefined ? Number(m[1]) : parseInt(m[2]!, 16);
  try {
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : raw;
  } catch {
    return raw;
  }
}

/** Spans of Postapad syntax inside the text: note links, note embeds, attachment embeds, labels. */
function collectSpans(src: string, opts: RenderOptions): Span[] {
  const spans: Span[] = [];
  if (src.includes("[[")) {
    const found = findLinks(src);
    for (const l of found.notes) {
      spans.push({
        from: l.from,
        to: l.to,
        make: () => {
          const title = l.text ?? opts.linkTitle?.(l.target) ?? null;
          const label =
            title ?? (l.target.kind === "id" ? l.target.id.toUpperCase() : l.target.title);
          const state = opts.linkState?.(l.target) ?? "ok";
          return el("a", [text(label)], `pr-notelink pr-notelink-${state}`, {
            action: { kind: "note", target: l.target, anchor: l.anchor },
          });
        },
      });
    }
    for (const e of found.noteEmbeds) {
      const target: NoteLinkTarget = { kind: "id", id: e.id };
      spans.push({
        from: e.from,
        to: e.to,
        make: () => {
          const label = e.text ?? opts.linkTitle?.(target) ?? e.id;
          const state = opts.linkState?.(target) ?? "ok";
          return el("a", [text(label)], `pr-notelink pr-notelink-${state} pr-noteembed`, {
            action: { kind: "note", target, anchor: e.anchor },
          });
        },
      });
    }
    for (const e of findEmbeds(src)) {
      spans.push({
        from: e.from,
        to: e.to,
        make: () => el("span", [text(e.name)], "pr-attachment"),
      });
    }
  }
  const labels = opts.labels ?? [];
  if (labels.length > 0 && src.includes("[")) {
    for (const m of findLabelMatches(src, labels)) {
      spans.push({
        from: m.from,
        to: m.to,
        make: () =>
          el("span", [text(src.slice(m.from + 1, m.to - 1))], "pr-label", {
            ...(opts.tasksClickable ? { action: { kind: "label" as const, name: m.name } } : {}),
          }),
      });
    }
  }
  spans.sort((a, b) => a.from - b.from || b.to - a.to);
  // Drop spans that overlap an earlier one (a label inside link text belongs to the link).
  const out: Span[] = [];
  let end = -1;
  for (const s of spans) {
    if (s.from < end) continue;
    out.push(s);
    end = s.to;
  }
  return out;
}

/** The Markdown source rendered as a tree. Never throws; text the parser does not know is drawn as text. */
export function markdownToTree(src: string, opts: RenderOptions = {}): RenderNode[] {
  const tree = (opts.math === true ? markdownParser : markdownParserNoMath).parse(src);
  const spans = collectSpans(src, opts);
  const MARKS = new Set([
    "EmphasisMark",
    "CodeMark",
    "LinkMark",
    "HeaderMark",
    "ListMark",
    "QuoteMark",
    "TaskMarker",
    "TableDelimiter",
    "StrikethroughMark",
    "SubscriptMark",
    "SuperscriptMark",
    "EmojiMark",
  ]);

  /** Index of the first span that ends after `pos` (spans are sorted and do not overlap). */
  function firstSpan(pos: number): number {
    let lo = 0;
    let hi = spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (spans[mid]!.to <= pos) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Plain text of [from, to), with Postapad spans replaced by chips. */
  function plain(out: RenderNode[], from: number, to: number): void {
    let pos = from;
    for (let i = firstSpan(pos); i < spans.length; i++) {
      const s = spans[i]!;
      if (s.from >= to) break;
      if (s.from < pos || s.to > to) continue;
      if (s.from > pos) out.push(text(src.slice(pos, s.from)));
      out.push(s.make());
      pos = s.to;
    }
    if (pos < to) out.push(text(src.slice(pos, to)));
  }

  function inlineKids(node: SyntaxNode, from = node.from, to = node.to): RenderNode[] {
    const out: RenderNode[] = [];
    let pos = from;
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.to <= pos) continue;
      if (c.from >= to) break;
      // The parser reads `[[x]]` as a reference link and `![[x]]` as an image: a Postapad span that crosses or
      // equals the node wins and the node's own parts are drawn as text inside it.
      const s = spans[firstSpan(pos)];
      if (
        s !== undefined &&
        s.from >= pos &&
        s.from < c.to &&
        s.to <= to &&
        !(s.from >= c.from && s.to <= c.to && (s.from > c.from || s.to < c.to))
      ) {
        plain(out, pos, s.to);
        pos = s.to;
        if (c.to > pos) {
          plain(out, pos, Math.min(c.to, to));
          pos = Math.min(c.to, to);
        }
        continue;
      }
      if (c.from > pos) plain(out, pos, c.from);
      inline(out, c);
      pos = c.to;
    }
    if (pos < to) plain(out, pos, to);
    return out;
  }

  function inline(out: RenderNode[], n: SyntaxNode): void {
    const name = n.name;
    if (MARKS.has(name)) return;
    switch (name) {
      case "Emphasis":
        out.push(el("em", inlineKids(n)));
        return;
      case "StrongEmphasis":
        out.push(el("strong", inlineKids(n)));
        return;
      case "Strikethrough":
        out.push(el("del", inlineKids(n)));
        return;
      case "InlineCode": {
        const marks: SyntaxNode[] = [];
        for (let c = n.firstChild; c; c = c.nextSibling) if (c.name === "CodeMark") marks.push(c);
        const a = marks[0]?.to ?? n.from;
        const b = marks.length > 1 ? marks[marks.length - 1]!.from : n.to;
        out.push(el("code", [text(src.slice(a, b))]));
        return;
      }
      case "InlineMath": {
        if (opts.math !== true) {
          plain(out, n.from, n.to);
          return;
        }
        const marks = n.node.getChildren("MathMark");
        const a = marks[0]?.to ?? n.from;
        const b = marks.length > 1 ? marks[marks.length - 1]!.from : n.to;
        out.push(mathNode(src.slice(n.from, n.to), src.slice(a, b), a - n.from === 2));
        return;
      }
      case "Escape":
        out.push(text(src.slice(n.from + 1, n.to)));
        return;
      case "Entity":
        out.push(text(decodeEntity(src.slice(n.from, n.to))));
        return;
      case "HardBreak":
        out.push(el("br"));
        return;
      case "Image": {
        const marks: SyntaxNode[] = [];
        for (let c = n.firstChild; c; c = c.nextSibling) if (c.name === "LinkMark") marks.push(c);
        const alt =
          marks.length >= 2 ? src.slice(marks[0]!.to, marks[1]!.from) : src.slice(n.from, n.to);
        out.push(el("span", [text(alt === "" ? "image" : alt)], "pr-image"));
        return;
      }
      case "Link": {
        let url = "";
        let reference = false;
        const marks: SyntaxNode[] = [];
        for (let c = n.firstChild; c; c = c.nextSibling) {
          if (c.name === "URL") url = src.slice(c.from, c.to);
          else if (c.name === "LinkLabel") reference = true;
          else if (c.name === "LinkMark") marks.push(c);
        }
        if (url === "" && !reference) {
          plain(out, n.from, n.to); // `[word]` with no address is text
          return;
        }
        const a = marks[0]?.to ?? n.from;
        const b = marks[1]?.from ?? n.to;
        const kids = inlineKids(n, a, b);
        out.push(
          isOpenableUrl(url)
            ? el("a", kids, "pr-link", { attrs: { "data-url": url }, action: { kind: "url", url } })
            : el("span", kids),
        );
        return;
      }
      case "Autolink":
      case "URL": {
        const raw = src.slice(n.from, n.to).replace(/^<|>$/g, "");
        const url = /^www\./i.test(raw) ? `https://${raw}` : raw;
        out.push(
          isOpenableUrl(url)
            ? el("a", [text(raw)], "pr-link", {
                attrs: { "data-url": url },
                action: { kind: "url", url },
              })
            : text(raw),
        );
        return;
      }
      default:
        plain(out, n.from, n.to);
    }
  }

  const trimEndText = (kids: RenderNode[]): RenderNode[] => {
    const last = kids[kids.length - 1];
    if (last?.t === "text") kids[kids.length - 1] = text(last.v.replace(/\s+$/, ""));
    return kids;
  };
  const trimHeading = (kids: RenderNode[]): RenderNode[] => {
    const first = kids[0];
    if (first?.t === "text") kids[0] = text(first.v.replace(/^\s+/, ""));
    return trimEndText(kids);
  };

  function codeOf(n: SyntaxNode): string {
    const parts: string[] = [];
    for (let c = n.firstChild; c; c = c.nextSibling)
      if (c.name === "CodeText") parts.push(src.slice(c.from, c.to));
    return parts.join("\n");
  }

  function tableAligns(n: SyntaxNode): string[] {
    for (let c = n.firstChild; c; c = c.nextSibling) {
      if (c.name !== "TableDelimiter") continue;
      const row = src.slice(c.from, c.to);
      if (!row.includes("-")) continue;
      return row
        .replace(/^\s*\|/, "")
        .replace(/\|\s*$/, "")
        .split("|")
        .map((s) => {
          const x = s.trim();
          return x.startsWith(":") && x.endsWith(":")
            ? "center"
            : x.endsWith(":")
              ? "right"
              : x.startsWith(":")
                ? "left"
                : "";
        });
    }
    return [];
  }

  function table(n: SyntaxNode): RenderNode {
    const aligns = tableAligns(n);
    const row = (r: SyntaxNode, cell: string): RenderNode => {
      const cells: RenderNode[] = [];
      let i = 0;
      for (let c = r.firstChild; c; c = c.nextSibling) {
        if (c.name !== "TableCell") continue;
        const align = aligns[i++];
        cells.push(
          el(cell, inlineKids(c), undefined, align ? { attrs: { "data-align": align } } : {}),
        );
      }
      return el("tr", cells);
    };
    const head: RenderNode[] = [];
    const body: RenderNode[] = [];
    for (let c = n.firstChild; c; c = c.nextSibling) {
      if (c.name === "TableHeader") head.push(row(c, "th"));
      else if (c.name === "TableRow") body.push(row(c, "td"));
    }
    return el("table", [
      ...(head.length > 0 ? [el("thead", head)] : []),
      ...(body.length > 0 ? [el("tbody", body)] : []),
    ]);
  }

  function listItem(li: SyntaxNode): RenderNode {
    const kids: RenderNode[] = [];
    let cls: string | undefined;
    for (let c = li.firstChild; c; c = c.nextSibling) {
      if (c.name === "ListMark") continue;
      if (c.name === "Task") {
        cls = "pr-task";
        let marker: SyntaxNode | null = null;
        for (let t = c.firstChild; t; t = t.nextSibling) if (t.name === "TaskMarker") marker = t;
        const checked = marker ? /\[[xX]\]/.test(src.slice(marker.from, marker.to)) : false;
        const box = marker
          ? el("span", [text(checked ? "☑" : "☐")], "pr-check", {
              attrs: { "aria-hidden": "true", "data-checked": checked ? "1" : "0" },
              ...(opts.tasksClickable
                ? { action: { kind: "task" as const, offset: marker.from, checked } }
                : {}),
            })
          : null;
        const rest = inlineKids(c, marker?.to ?? c.from, c.to);
        if (rest[0]?.t === "text") rest[0] = text(rest[0].v.replace(/^[ \t]+/, ""));
        kids.push(...(box ? [box, text(" ")] : []), ...rest);
      } else block(kids, c);
    }
    return el("li", kids, cls);
  }

  function block(out: RenderNode[], n: SyntaxNode): void {
    const name = n.name;
    const h = /^ATXHeading([1-6])$/.exec(name);
    if (h) {
      out.push(el(`h${h[1]}`, trimHeading(inlineKids(n))));
      return;
    }
    switch (name) {
      case "Paragraph":
        out.push(el("p", trimEndText(inlineKids(n))));
        return;
      case "SetextHeading1":
      case "SetextHeading2": {
        let to = n.to;
        for (let c = n.firstChild; c; c = c.nextSibling) if (c.name === "HeaderMark") to = c.from;
        out.push(
          el(name === "SetextHeading1" ? "h1" : "h2", trimHeading(inlineKids(n, n.from, to))),
        );
        return;
      }
      case "Blockquote": {
        const kids: RenderNode[] = [];
        for (let c = n.firstChild; c; c = c.nextSibling) if (c.name !== "QuoteMark") block(kids, c);
        out.push(el("blockquote", kids));
        return;
      }
      case "BulletList":
      case "OrderedList": {
        const items: RenderNode[] = [];
        let start = "";
        for (let c = n.firstChild; c; c = c.nextSibling) {
          if (c.name !== "ListItem") continue;
          if (name === "OrderedList" && start === "") {
            const m = /^\s*(\d+)/.exec(src.slice(c.from, c.to));
            start = m?.[1] ?? "1";
          }
          items.push(listItem(c));
        }
        out.push(
          el(
            name === "BulletList" ? "ul" : "ol",
            items,
            undefined,
            start !== "" && start !== "1" ? { attrs: { start } } : {},
          ),
        );
        return;
      }
      case "FencedCode": {
        let lang = "";
        for (let c = n.firstChild; c; c = c.nextSibling)
          if (c.name === "CodeInfo") lang = src.slice(c.from, c.to).trim().split(/\s+/)[0] ?? "";
        const cls = /^[\w+#.-]{1,32}$/.test(lang) ? `language-${lang}` : undefined;
        out.push(el("pre", [el("code", [text(codeOf(n))], cls)], "pr-code"));
        return;
      }
      case "CodeBlock": {
        const raw = codeOf(n);
        out.push(el("pre", [el("code", [text(raw)])], "pr-code"));
        return;
      }
      case "BlockMath": {
        if (opts.math !== true) {
          out.push(el("p", [text(src.slice(n.from, n.to))]));
          return;
        }
        const marks = n.node.getChildren("MathMark");
        const a = marks[0]?.to ?? n.from;
        const b = marks.length > 1 ? marks[marks.length - 1]!.from : n.to;
        out.push(mathNode(src.slice(n.from, n.to), src.slice(a, b), true, true));
        return;
      }
      case "HorizontalRule":
        out.push(el("hr"));
        return;
      case "Table":
        out.push(table(n));
        return;
      case "LinkReference":
      case "CommentBlock":
        return;
      case "HTMLBlock":
      case "ProcessingInstructionBlock":
        out.push(el("p", [text(src.slice(n.from, n.to))], "pr-raw"));
        return;
      default:
        if (n.firstChild) {
          for (let c: SyntaxNode | null = n.firstChild; c; c = c.nextSibling) block(out, c);
        } else if (src.slice(n.from, n.to).trim() !== "")
          out.push(el("p", [text(src.slice(n.from, n.to))]));
    }
  }

  const out: RenderNode[] = [];
  const root = tree.topNode;
  for (let c = root.firstChild; c; c = c.nextSibling) block(out, c);
  return out;
}

/** The text a tree shows, for tests and for the print order check. */
export function treeText(nodes: readonly RenderNode[]): string {
  return nodes.map((n) => (n.t === "text" ? n.v : treeText(n.kids))).join("");
}
