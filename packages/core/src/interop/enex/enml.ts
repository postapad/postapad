// ENML to Markdown (docs/IMPORT-EXPORT.md 6.2). The ENML text is tokenized (never parsed by a DOM),
// built into a small tree and written as blocks of Markdown lines. Text is escaped so it reads back
// as the same text; nothing is executed or fetched; link targets are copied as text.
import { formatEmbed } from "../../links/syntax";
import type { LossKind } from "../types";
import { asciiLower, tokenizePositioned, VOID_ELEMENTS, type PositionedToken } from "./tokenizer";

/** Elements dropped together with their content (`unknown-element`). */
export const DROPPED_ELEMENTS: ReadonlySet<string> = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "form",
  "head",
]);

/** Link schemes that are never written as a link: only the link text is kept. */
const NEUTRALISED_SCHEMES: ReadonlySet<string> = new Set(["javascript", "vbscript", "data"]);

interface El {
  readonly name: string;
  readonly attrs: readonly (readonly [string, string])[];
  readonly children: Node[];
  /** Source range from `<name` to the end of its end tag (or the end of the input when unclosed). */
  readonly from: number;
  to: number;
  closed: boolean;
}
type Node = El | { readonly text: string };

const isEl = (n: Node): n is El => "name" in n;

function attr(el: El, name: string): string | undefined {
  for (const [k, v] of el.attrs) if (k === name) return v;
  return undefined;
}

/**
 * Builds a tree from tokens: an end tag closes elements up to the matching open one or is ignored;
 * void and self-closing elements are leaves; dropped elements are skipped with their content.
 * Depth is already bounded by the tokenizer, so the tree is at most 257 levels deep.
 */
export function buildTree(
  tokens: readonly PositionedToken[],
  textLength: number,
  onDropped: (name: string) => void = () => undefined,
): El {
  const root: El = {
    name: "#root",
    attrs: [],
    children: [],
    from: 0,
    to: textLength,
    closed: true,
  };
  const stack: El[] = [root];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    const top = stack[stack.length - 1]!;
    if (t.kind === "text" || t.kind === "cdata") {
      top.children.push({ text: t.text });
    } else if (t.kind === "start") {
      if (DROPPED_ELEMENTS.has(t.name)) {
        onDropped(t.name);
        if (t.selfClosing) continue;
        let depth = 1;
        while (depth > 0 && i + 1 < tokens.length) {
          const u = tokens[++i]!;
          if (u.kind === "start" && u.name === t.name && !u.selfClosing) depth++;
          else if (u.kind === "end" && u.name === t.name) depth--;
        }
        continue;
      }
      const el: El = {
        name: t.name,
        attrs: t.attrs,
        children: [],
        from: t.from,
        to: textLength,
        closed: false,
      };
      top.children.push(el);
      if (!t.selfClosing && !VOID_ELEMENTS.has(t.name)) stack.push(el);
      else {
        el.to = t.to;
        el.closed = true;
      }
    } else {
      let at = -1;
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k]!.name === t.name) {
          at = k;
          break;
        }
      }
      if (at === -1) continue;
      const el = stack[at]!;
      el.to = t.to;
      el.closed = true;
      stack.length = at;
    }
  }
  return root;
}

/** Text of an element and its descendants (no markup). */
export function textContent(nodes: readonly Node[]): string {
  let s = "";
  for (const n of nodes) s += isEl(n) ? textContent(n.children) : n.text;
  return s;
}

/** Elements that make blocks (an inline element holding one becomes transparent). */
const BLOCK_ELEMENTS: ReadonlySet<string> = new Set([
  "div",
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "blockquote",
  "hr",
  "pre",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "td",
  "th",
  "en-media",
  "en-crypt",
  "en-note",
]);

const FORMAT_ONLY: ReadonlySet<string> = new Set(["u", "font", "sup", "sub"]);
const BOLD: ReadonlySet<string> = new Set(["b", "strong"]);
const ITALIC: ReadonlySet<string> = new Set(["i", "em"]);
const STRIKE: ReadonlySet<string> = new Set(["s", "strike", "del"]);
const KNOWN_INLINE: ReadonlySet<string> = new Set([
  ...FORMAT_ONLY,
  ...BOLD,
  ...ITALIC,
  ...STRIKE,
  "span",
  "code",
  "a",
  "img",
  "br",
  "en-todo",
]);

const COLOUR_STYLE = /(?:^|[;\s])(?:color|background(?:-color)?|--en-highlight)\s*:/i;

/** One block of Markdown lines. */
interface Block {
  readonly lines: readonly string[];
  readonly spaced: boolean;
  /** The first line starts with a task marker made from an `en-todo`. */
  readonly todo?: boolean;
}

interface Flags {
  readonly strike: boolean;
  readonly bold: boolean;
  readonly italic: boolean;
  /** Inside link text: brackets are escaped. */
  readonly link: boolean;
  readonly table: boolean;
  /** Inside a list item: lists are not spaced. */
  readonly inList: boolean;
}

const NO_FLAGS: Flags = {
  strike: false,
  bold: false,
  italic: false,
  link: false,
  table: false,
  inList: false,
};

/** What the converter needs from the note being built. */
export interface EnmlContext {
  readonly lossy: Partial<Record<LossKind, number>>;
  /** Attachment name of the resource with this MD5 (lower-case hex), or null. Marks it referenced. */
  mediaName(hash: string): string | null;
  /** Adds an attachment holding `raw` (an `en-crypt` element's source) and returns its name. */
  addEncrypted(raw: string): string;
}

const count = (ctx: EnmlContext, kind: LossKind): void => {
  ctx.lossy[kind] = (ctx.lossy[kind] ?? 0) + 1;
};

/** Runs of whitespace (not U+00A0) become one space. */
const collapse = (s: string): string => s.replace(/[ \t\n\r\f]+/g, " ");

/** Escapes text so it reads back as the same text (docs/IMPORT-EXPORT.md 6.2, Text). */
export function escapeText(s: string, flags: Pick<Flags, "strike" | "link" | "table">): string {
  const brackets = flags.strike || flags.link || /\[\[|\]\]|\]\(|\]\[/.test(s);
  return s.replace(/[\\`*_<~|[\]]|&(?=#?[A-Za-z0-9]+;)/g, (c) => {
    if (c === "|") return flags.table ? "\\|" : c;
    if (c === "[" || c === "]") return brackets ? `\\${c}` : c;
    return `\\${c}`;
  });
}

/** Lower-case scheme of a URL as a browser reads it (control characters and spaces ignored), or "". */
export function schemeOf(url: string): string {
  // eslint-disable-next-line no-control-regex -- browsers ignore these characters in a scheme
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(url.replace(/[\x00-\x20]/g, ""));
  return m ? asciiLower(m[1]!) : "";
}

/** Escapes what would start a Markdown block at the start of a line. */
export function escapeLineStart(line: string): string {
  if (/^[#>+=-]/.test(line)) return `\\${line}`;
  const m = /^(\d+)[.)]/.exec(line);
  if (m) return `${m[1]!}\\${line.slice(m[1]!.length)}`;
  return line;
}

/** Joins two inline pieces, keeping one space where both have one at the seam. */
function joinInline(a: string, b: string): string {
  if (b.startsWith(" ") && (a === "" || a.endsWith(" ") || a.endsWith("\n"))) return a + b.slice(1);
  return a + b;
}

/** `[leading, core, trailing]`: spaces and line breaks at both ends split off (linear, no regex). */
function splitEdges(s: string): [string, string, string] {
  const edge = (c: string | undefined): boolean => c === " " || c === "\n";
  let a = 0;
  while (a < s.length && edge(s[a])) a++;
  let b = s.length;
  while (b > a && edge(s[b - 1])) b--;
  return [s.slice(0, a), s.slice(a, b), s.slice(b)];
}

/** Wraps inline text in a marker, moving leading and trailing whitespace outside. */
function wrap(marker: string, inner: string): string {
  const [lead, core, trail] = splitEdges(inner);
  if (core === "") return inner;
  return `${lead}${marker}${core}${marker}${trail}`;
}

/** A Markdown link destination: `<...>` when it holds a space, parenthesis or angle bracket. */
export function formatDestination(href: string): string {
  // eslint-disable-next-line no-control-regex -- control characters cannot stay in a destination
  if (!/[ ()<>\x00-\x1f\x7f]/.test(href)) return href;
  const inner = href.replace(
    // eslint-disable-next-line no-control-regex -- see above
    /[<>\x00-\x1f\x7f]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
  return `<${inner}>`;
}

/** A code span whose fence is one backtick longer than the longest backtick run inside. */
function codeSpan(raw: string, table: boolean): string {
  let s = collapse(raw);
  if (s.trim() === "") return s;
  let longest = 0;
  for (const run of s.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const fence = "`".repeat(longest + 1);
  const pad = s.startsWith("`") || s.endsWith("`") || (s.startsWith(" ") && s.endsWith(" "));
  if (table) s = s.replace(/\|/g, "\\|");
  return pad ? `${fence} ${s} ${fence}` : `${fence}${s}${fence}`;
}

/** Text of a code block: text kept as is, `br` and block elements as line breaks. */
function preText(nodes: readonly Node[]): string {
  let s = "";
  const newline = (): void => {
    if (s !== "" && !s.endsWith("\n")) s += "\n";
  };
  const walk = (list: readonly Node[]): void => {
    for (const n of list) {
      if (!isEl(n)) s += n.text;
      else if (n.name === "br") s += "\n";
      else if (BLOCK_ELEMENTS.has(n.name)) {
        newline();
        walk(n.children);
        newline();
      } else walk(n.children);
    }
  };
  walk(nodes);
  return s.replace(/\r\n?/g, "\n").replace(/^\n/, "").replace(/\n+$/, "");
}

function codeBlock(nodes: readonly Node[]): Block {
  const text = preText(nodes);
  let longest = 0;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return { lines: [fence, ...(text === "" ? [] : text.split("\n")), fence], spaced: true };
}

/** Lines of blocks joined: a blank line next to a spaced block, else one line break. */
export function joinBlocks(blocks: readonly Block[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    if (i > 0 && (b.spaced || blocks[i - 1]!.spaced)) out.push("");
    out.push(...b.lines);
  }
  return out;
}

const TODO_PREFIX = (checked: boolean): string => (checked ? "- [x] " : "- [ ] ");

/** Converts one ENML document to Markdown blocks. */
class Converter {
  private readonly blockCache = new Map<El, boolean>();

  constructor(
    private readonly ctx: EnmlContext,
    /** The ENML text the tree was built from (source bytes of `en-crypt`). */
    private readonly source: string,
  ) {}

  /** The element or a descendant makes blocks. */
  hasBlock(el: El): boolean {
    const cached = this.blockCache.get(el);
    if (cached !== undefined) return cached;
    let found = false;
    for (const c of el.children) {
      if (isEl(c) && (BLOCK_ELEMENTS.has(c.name) || this.hasBlock(c))) {
        found = true;
        break;
      }
    }
    this.blockCache.set(el, found);
    return found;
  }

  /** Blocks of a container's children. `spaced`: blocks made from its own inline text are spaced. */
  container(nodes: readonly Node[], flags: Flags, spaced: boolean): Block[] {
    const c = new Collector(spaced, flags.table);
    this.walk(nodes, c, flags);
    c.flush();
    return c.blocks;
  }

  private walk(nodes: readonly Node[], c: Collector, flags: Flags): void {
    for (const n of nodes) {
      if (!isEl(n)) {
        c.inline(escapeText(collapse(n.text), flags));
        continue;
      }
      const name = n.name;
      if (name === "br") c.inline("\n");
      else if (name === "en-todo") {
        const checked = asciiLower(attr(n, "checked") ?? "") === "true";
        if (c.atStart()) c.todo = checked;
        else c.inline(checked ? "\\[x\\]" : "\\[ \\]");
      } else if (BLOCK_ELEMENTS.has(name)) {
        c.flush();
        c.blocks.push(...this.block(n, flags));
      } else if (this.hasBlock(n)) {
        // An inline element around blocks: its formatting cannot wrap them and is dropped.
        this.countInline(n, true);
        this.walk(n.children, c, flags);
      } else c.inline(this.inlineEl(n, flags));
    }
  }

  /** Counts what an inline element loses; `transparent`: its own formatting is dropped too. */
  private countInline(el: El, transparent: boolean): void {
    const name = el.name;
    if (FORMAT_ONLY.has(name)) count(this.ctx, "formatting-dropped");
    else if (name === "span") {
      if ((attr(el, "style") ?? "").trim() !== "") count(this.ctx, "formatting-dropped");
    } else if (!KNOWN_INLINE.has(name)) count(this.ctx, "unknown-element");
    else if (transparent) count(this.ctx, "formatting-dropped");
  }

  private inlineChildren(nodes: readonly Node[], flags: Flags): string {
    let s = "";
    for (const n of nodes) {
      if (!isEl(n)) s = joinInline(s, escapeText(collapse(n.text), flags));
      else s = joinInline(s, this.inlineEl(n, flags));
    }
    return s;
  }

  /** Markdown of an inline element (one that holds no block). `br` is `\n`. */
  private inlineEl(el: El, flags: Flags): string {
    const name = el.name;
    if (name === "br") return "\n";
    if (name === "en-todo") {
      return asciiLower(attr(el, "checked") ?? "") === "true" ? "\\[x\\]" : "\\[ \\]";
    }
    if (BOLD.has(name)) {
      const inner = this.inlineChildren(el.children, { ...flags, bold: true });
      return flags.bold ? inner : wrap("**", inner);
    }
    if (ITALIC.has(name)) {
      const inner = this.inlineChildren(el.children, { ...flags, italic: true });
      return flags.italic ? inner : wrap("*", inner);
    }
    if (STRIKE.has(name)) {
      const inner = this.inlineChildren(el.children, { ...flags, strike: true });
      return flags.strike ? inner : wrap("~~", inner);
    }
    if (name === "code") return codeSpan(textContent(el.children), flags.table);
    if (name === "a") return this.link(el, flags);
    if (name === "img") {
      const alt = escapeText(collapse(attr(el, "alt") ?? "").trim(), { ...flags, link: true });
      const src = (attr(el, "src") ?? "").trim();
      if (src === "") return alt;
      if (NEUTRALISED_SCHEMES.has(schemeOf(src))) {
        count(this.ctx, "formatting-dropped");
        return alt;
      }
      return `![${alt}](${formatDestination(src)})`;
    }
    this.countInline(el, false);
    return this.inlineChildren(el.children, flags);
  }

  private link(el: El, flags: Flags): string {
    const href = (attr(el, "href") ?? "").trim();
    const text = this.inlineChildren(el.children, { ...flags, link: true });
    if (href === "") return text;
    const lower = schemeOf(href);
    if (NEUTRALISED_SCHEMES.has(lower)) {
      count(this.ctx, "formatting-dropped");
      return text;
    }
    if (lower === "evernote") count(this.ctx, "evernote-link");
    const [lead, core, trail] = splitEdges(text);
    const dest = formatDestination(href);
    if (core === "") {
      if (/^[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*$/.test(href)) return `${lead}<${href}>${trail}`;
      return `${lead}[${escapeText(href, { ...flags, link: true })}](${dest})${trail}`;
    }
    return `${lead}[${core}](${dest})${trail}`;
  }

  /** Blocks of a block element. */
  block(el: El, flags: Flags): Block[] {
    const name = el.name;
    switch (name) {
      case "div": {
        const style = attr(el, "style") ?? "";
        if (/-en-codeblock\s*:\s*true/i.test(style)) return [codeBlock(el.children)];
        if (COLOUR_STYLE.test(style)) count(this.ctx, "formatting-dropped");
        return this.container(el.children, flags, false);
      }
      case "p":
        return this.container(el.children, flags, true);
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6": {
        const lines = joinBlocks(this.container(el.children, flags, false));
        const text = lines
          .map((l) => l.trim())
          .filter((l) => l !== "")
          .join(" ");
        if (text === "") return [];
        return [{ lines: [`${"#".repeat(Number(name[1]))} ${text}`], spaced: true }];
      }
      case "ul":
      case "ol": {
        const lines = this.list(el, flags);
        return lines.length === 0 ? [] : [{ lines, spaced: !flags.inList }];
      }
      case "li": {
        const fake: El = { ...el, name: "ul", attrs: [], children: [el] };
        const lines = this.list(fake, flags);
        return lines.length === 0 ? [] : [{ lines, spaced: !flags.inList }];
      }
      case "blockquote": {
        const lines = joinBlocks(this.container(el.children, flags, false));
        if (lines.length === 0) return [];
        return [{ lines: lines.map((l) => (l === "" ? ">" : `> ${l}`)), spaced: true }];
      }
      case "hr":
        return [{ lines: ["***"], spaced: true }];
      case "pre":
        return [codeBlock(el.children)];
      case "table":
        return this.table(el, flags);
      case "en-media": {
        const hash = asciiLower((attr(el, "hash") ?? "").trim());
        const media = this.ctx.mediaName(hash);
        if (media === null) {
          count(this.ctx, "missing-attachment");
          return [];
        }
        return [{ lines: [formatEmbed(media)], spaced: true }];
      }
      case "en-crypt": {
        const media = this.ctx.addEncrypted(this.source.slice(el.from, el.to));
        count(this.ctx, "encrypted-section");
        return [
          { lines: ["Encrypted section, kept as attachment:"], spaced: true },
          { lines: [formatEmbed(media)], spaced: true },
        ];
      }
      default:
        // en-note nested, and table parts outside a table: their content, like a div.
        return this.container(el.children, flags, false);
    }
  }

  private list(list: El, flags: Flags): string[] {
    const ordered = list.name === "ol";
    const todoList = !ordered && /--en-todo\s*:\s*true/i.test(attr(list, "style") ?? "");
    const inner: Flags = { ...flags, inList: true };
    const out: string[] = [];
    let n = 0;
    let loose: Node[] = [];
    const item = (nodes: readonly Node[], li: El | null): void => {
      const c = new Collector(false, flags.table);
      c.itemMode = true;
      this.walk(nodes, c, inner);
      c.flush();
      const blocks = c.blocks;
      let lines = joinBlocks(blocks);
      let todo: boolean | null = c.todo;
      if (todo === null && blocks[0]?.todo === true && lines[0] !== undefined) {
        todo = lines[0].startsWith("- [x] ");
        lines = [lines[0].slice(6), ...lines.slice(1)];
      }
      if (todo === null && todoList && li !== null) {
        todo = /--en-checked\s*:\s*true/i.test(attr(li, "style") ?? "");
      }
      if (lines.length === 0 && todo === null) return;
      n++;
      const marker = ordered ? `${n}. ` : "- ";
      const box = todo === null ? "" : todo ? "[x] " : "[ ] ";
      const indent = " ".repeat(marker.length);
      const first = lines[0] ?? "";
      out.push(`${marker}${box}${first}`.trimEnd());
      for (const l of lines.slice(1)) out.push(l === "" ? "" : indent + l);
    };
    const flushLoose = (): void => {
      if (loose.some((x) => isEl(x) || x.text.trim() !== "")) item(loose, null);
      loose = [];
    };
    for (const child of list.children) {
      if (isEl(child) && child.name === "li") {
        flushLoose();
        item(child.children, child);
      } else loose.push(child);
    }
    flushLoose();
    return out;
  }

  private table(table: El, flags: Flags): Block[] {
    const rows: El[] = [];
    const collectRows = (el: El, depth: number): void => {
      for (const c of el.children) {
        if (!isEl(c)) continue;
        if (c.name === "tr") rows.push(c);
        else if (depth === 0 && (c.name === "thead" || c.name === "tbody" || c.name === "tfoot")) {
          collectRows(c, 1);
        }
      }
    };
    collectRows(table, 0);
    const cells = rows.map((r) =>
      r.children.filter((c): c is El => isEl(c) && (c.name === "td" || c.name === "th")),
    );
    const width = cells[0]?.length ?? 0;
    const gfm =
      width > 0 &&
      cells.every((r) => r.length === width) &&
      cells.every((r) => r.every((c) => this.simpleCell(c)));
    const inner: Flags = { ...flags, table: true };
    const cellText = (c: El): string =>
      joinBlocks(this.container(c.children, inner, false))
        .map((l) => l.trim())
        .filter((l) => l !== "")
        .join(" ");
    const text = cells.map((r) => r.map(cellText));
    if (gfm) {
      const line = (r: readonly string[]): string => `| ${r.join(" | ")} |`;
      const lines = [line(text[0]!), line(text[0]!.map(() => "---")), ...text.slice(1).map(line)];
      return [{ lines, spaced: true }];
    }
    const lines = text.filter((r) => r.length > 0).map((r) => escapeLineStart(r.join(" | ")));
    if (rows.length > 0) count(this.ctx, "table-flattened");
    return lines.length === 0 ? [] : [{ lines, spaced: true }];
  }

  /** A cell a GFM table can hold: no spans, inline content (or divs and paragraphs of it). */
  private simpleCell(cell: El): boolean {
    for (const a of ["rowspan", "colspan"]) {
      const v = attr(cell, a);
      if (v !== undefined && v.trim() !== "1") return false;
    }
    const inlineOnly = (el: El, allowWrapper: boolean): boolean =>
      el.children.every((c) => {
        if (!isEl(c)) return true;
        if ((c.name === "div" || c.name === "p") && allowWrapper) return inlineOnly(c, false);
        return !BLOCK_ELEMENTS.has(c.name) && !this.hasBlock(c);
      });
    return inlineOnly(cell, true);
  }
}

/** Collects inline text into lines and finished blocks. */
class Collector {
  readonly blocks: Block[] = [];
  /** Inline Markdown of the block being built; `\n` separates lines. */
  private buf = "";
  /** `en-todo` at the start of the block: its checked state; null when there is none. */
  todo: boolean | null = null;
  /** A list item: the todo is reported to the list, not written as `- [ ] `. */
  itemMode = false;
  private itemTodoTaken = false;

  constructor(
    private readonly spaced: boolean,
    private readonly inTable: boolean,
  ) {}

  inline(s: string): void {
    this.buf = joinInline(this.buf, s);
  }

  /** Nothing but whitespace was written to the current block yet. */
  atStart(): boolean {
    if (this.todo !== null || this.buf.trim() !== "") return false;
    return !(this.itemMode && (this.itemTodoTaken || this.blocks.length > 0));
  }

  flush(): void {
    const raw = this.buf;
    const todo = this.todo;
    this.buf = "";
    if (raw === "" && todo === null) return;
    let lines = raw.split("\n").map((l) => l.replace(/^ +| +$/g, ""));
    const hadBreak = lines.length > 1;
    if (lines.every((l) => l === "")) {
      if (todo === null && !hadBreak) return;
      lines = todo === null ? [""] : [];
    } else if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    if (!this.inTable) lines = lines.map((l) => (l === "" ? l : escapeLineStart(l)));
    if (this.itemMode) {
      // The item's own todo stays in `this.todo` for the list; later blocks have none.
      this.itemTodoTaken = true;
      this.blocks.push({ lines, spaced: this.spaced });
      return;
    }
    this.todo = null;
    if (todo !== null) {
      const first = lines[0] ?? "";
      const rest = lines.slice(1).map((l) => (l === "" ? l : `  ${l}`));
      this.blocks.push({
        lines: [`${TODO_PREFIX(todo)}${first}`.trimEnd(), ...rest],
        spaced: false,
        todo: true,
      });
      return;
    }
    this.blocks.push({ lines, spaced: this.spaced });
  }
}

/** Result of converting one ENML document. */
export interface EnmlMarkdown {
  /** Blocks of the body, in order (the caller may append more). */
  readonly blocks: Block[];
}

export type { Block as EnmlBlock };

/**
 * Converts an ENML document (the text of `<content>`) to Markdown blocks. Only the content of
 * `en-note` is read (all of the text when there is none).
 */
export function enmlToBlocks(enml: string, ctx: EnmlContext): EnmlMarkdown {
  const tokens = tokenizePositioned(enml);
  const root = buildTree(tokens, enml.length, () => {
    count(ctx, "unknown-element");
  });
  const conv = new Converter(ctx, enml);
  const findNote = (el: El, depth: number): El | null => {
    for (const c of el.children) {
      if (!isEl(c)) continue;
      if (c.name === "en-note") return c;
      if (depth < 4) {
        const inner = findNote(c, depth + 1);
        if (inner) return inner;
      }
    }
    return null;
  };
  const note = findNote(root, 0) ?? root;
  return { blocks: conv.container(note.children, NO_FLAGS, false) };
}

/** Markdown body of blocks: joined, with a final `\n` when not empty. */
export function blocksToBody(blocks: readonly Block[]): string {
  const lines = joinBlocks(blocks);
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}
