// Finds the links of a note body (docs/FORMAT.md §6.3): note links, URL links and quotes.
// Read-only: never changes text, never fetches anything.
// Pure TypeScript: no DOM, Node or Electron APIs.

import { scanBody, type ScannedLine } from "../content/scan";
import { isWhitespace } from "../format/lines";
import {
  autolinkAt,
  bareUrlBoundary,
  bareUrlEnd,
  codeSpanEnds,
  inlineDestination,
  isOpenableUrl,
  newBareUrlMemo,
  noteLinkEnd,
  parseNoteLinkInside,
  unescapeMarkdown,
  type NoteLinkParts,
} from "./syntax";
import type { LinkScan, NoteLink, QuoteBlock, UrlLink, UrlLinkKind } from "./types";

/** Inline text scanned as one unit; `offsets[i]` is the body offset of `text[i]` (-1 for a joining `\n`). */
interface Run {
  readonly text: string;
  readonly offsets: readonly number[];
}

const DEFINITION = /^( {0,3})\[([^\]\\]+)\]:[ \t]*/;
const QUOTE_LINE = /^ {0,3}>/;
const QUOTE_PREFIX = /^(?: {0,3}> ?)+/;

/** A link reference definition line `[label]: destination` (the title, if any, is ignored). */
function definitionOf(l: ScannedLine): UrlLink | null {
  if (l.kind !== "text") return null;
  const m = DEFINITION.exec(l.text);
  if (!m) return null;
  let p = m[0].length;
  let raw: string;
  if (l.text[p] === "<") {
    const close = l.text.indexOf(">", p + 1);
    if (close === -1 || l.text.slice(p + 1, close).includes("<")) return null;
    raw = l.text.slice(p + 1, close);
    p = close + 1;
  } else {
    const start = p;
    while (p < l.text.length && l.text[p] !== " " && l.text[p] !== "\t") p++;
    raw = l.text.slice(start, p);
    if (raw === "") return null;
  }
  return urlLink("definition", l.start + m[1]!.length, l.start + p, unescapeMarkdown(raw), false);
}

function urlLink(
  kind: UrlLinkKind,
  from: number,
  to: number,
  href: string,
  image: boolean,
  email = false,
): UrlLink {
  const url =
    kind === "bare" && /^www\./.test(href) ? `http://${href}` : email ? `mailto:${href}` : href;
  return { from, to, kind, href, url, image, openable: isOpenableUrl(url) };
}

/**
 * Inline runs: consecutive paragraph lines (text and headings, after quote, list and task
 * markers) joined by `\n`, and each table row on its own with every `\|` read as `|` (GFM).
 * Link reference definition lines are not inline text; they are returned separately.
 */
function buildLinkRuns(lines: readonly ScannedLine[]): { runs: Run[]; definitions: UrlLink[] } {
  const runs: Run[] = [];
  const definitions: UrlLink[] = [];
  let text = "";
  let offsets: number[] = [];
  const flush = (): void => {
    if (text !== "") runs.push({ text, offsets });
    text = "";
    offsets = [];
  };
  for (const l of lines) {
    if (l.kind === "table") {
      flush();
      const from = QUOTE_PREFIX.exec(l.text)?.[0].length ?? 0;
      for (let i = from; i < l.text.length; i++) {
        if (l.text[i] === "\\" && l.text[i + 1] === "|") continue;
        text += l.text[i];
        offsets.push(l.start + i);
      }
      flush();
      continue;
    }
    if (l.kind !== "text" && l.kind !== "heading") {
      flush();
      continue;
    }
    const def = definitionOf(l);
    if (def) {
      flush();
      definitions.push(def);
      continue;
    }
    if (l.kind === "heading" || l.listItem) flush();
    else if (text !== "") {
      text += "\n";
      offsets.push(-1);
    }
    for (let i = l.inlineFrom; i < l.text.length; i++) {
      text += l.text[i];
      offsets.push(l.start + i);
    }
    if (l.kind === "heading") flush();
  }
  flush();
  return { runs, definitions };
}

interface RunNote {
  readonly from: number;
  readonly to: number;
  readonly parts: NoteLinkParts;
}
interface RunUrl {
  readonly from: number;
  readonly to: number;
  readonly kind: UrlLinkKind;
  readonly href: string;
  readonly image: boolean;
  readonly email: boolean;
}

/**
 * Scans one run left to right. Backslash escapes and code spans are skipped; `<...>`
 * autolinks and `[[...]]` note links are taken where they start; `[` / `![` open link text
 * that becomes an inline link when its `]` is followed by a valid `(destination)`.
 * A second pass finds bare URLs outside everything already taken.
 */
function scanRun(s: string): { notes: RunNote[]; urls: RunUrl[] } {
  const notes: RunNote[] = [];
  const urls: RunUrl[] = [];
  const openers: { pos: number; image: boolean }[] = [];
  // Text openers (not images) below this stack index can no longer start a link.
  let deadBelow = 0;
  const codeSpanEnd = codeSpanEnds(s);
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (c === "\\") {
      i += 2;
    } else if (c === "`") {
      i = codeSpanEnd(i);
    } else if (c === "<") {
      const a = autolinkAt(s, i);
      if (a) {
        urls.push({
          from: i,
          to: a.end,
          kind: "autolink",
          href: a.href,
          image: false,
          email: a.email,
        });
        i = a.end;
      } else i++;
    } else if (c === "[" && s[i + 1] === "[") {
      const end = noteLinkEnd(s, i);
      const parts = end === -1 ? null : parseNoteLinkInside(s.slice(i + 2, end - 2));
      if (parts) {
        notes.push({ from: i, to: end, parts });
        i = end;
      } else {
        openers.push({ pos: i, image: false });
        i++;
      }
    } else if (c === "!" && s[i + 1] === "[" && s[i + 2] !== "[") {
      openers.push({ pos: i + 1, image: true });
      i += 2;
    } else if (c === "[") {
      openers.push({ pos: i, image: false });
      i++;
    } else if (c === "]") {
      const o = openers.pop();
      const live = o !== undefined && (o.image || openers.length >= deadBelow);
      deadBelow = Math.min(deadBelow, openers.length);
      const d = o && live && s[i + 1] === "(" ? inlineDestination(s, i + 1) : null;
      if (o && d) {
        const from = o.image ? o.pos - 1 : o.pos;
        urls.push({
          from,
          to: d.end,
          kind: "inline",
          href: unescapeMarkdown(d.raw),
          image: o.image,
          email: false,
        });
        // Links cannot contain links: earlier `[` openers can no longer form one.
        if (!o.image) deadBelow = openers.length;
        i = d.end;
      } else i++;
    } else i++;
  }

  const taken = [...notes, ...urls].sort((a, b) => a.from - b.from);
  let t = 0;
  const memo = newBareUrlMemo();
  i = 0;
  while (i < s.length) {
    while (t < taken.length && taken[t]!.to <= i) t++;
    const next = taken[t];
    if (next && next.from <= i) {
      i = next.to;
      continue;
    }
    const c = s[i]!;
    if (c === "\\") {
      i += 2;
    } else if (c === "`") {
      i = codeSpanEnd(i);
    } else if ((c === "h" || c === "H" || c === "w") && bareUrlBoundary(s[i - 1])) {
      const end = bareUrlEnd(s, i, next ? next.from : s.length, memo);
      if (end !== -1) {
        urls.push({
          from: i,
          to: end,
          kind: "bare",
          href: s.slice(i, end),
          image: false,
          email: false,
        });
        i = end;
      } else i++;
    } else i++;
  }
  urls.sort((a, b) => a.from - b.from);
  return { notes, urls };
}

/** Index of the line containing body offset `at` (lines sorted by start). */
function lineAt(lines: readonly ScannedLine[], at: number): number {
  let lo = 0;
  let hi = lines.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lines[mid]!.start <= at) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** True when `s[from, to)` is only whitespace. */
function isBlankRange(s: string, from: number, to: number): boolean {
  for (let i = from; i < to; i++) if (!isWhitespace(s[i])) return false;
  return true;
}

/** The quote block a note link starts, if the link is the whole first line of a block quote. */
function quoteOf(
  lines: readonly ScannedLine[],
  body: string,
  link: NoteLink,
  index: number,
): QuoteBlock | null {
  const n = lineAt(lines, link.from);
  const line = lines[n]!;
  if (line.kind !== "text" || !QUOTE_LINE.test(line.text)) return null;
  if (n > 0 && QUOTE_LINE.test(lines[n - 1]!.text)) return null;
  // The link is the whole content: only whitespace around it after the quote markers.
  const prefix = QUOTE_PREFIX.exec(line.text)?.[0].length ?? 0;
  const from = link.from - line.start;
  const to = link.to - line.start;
  if (
    from < prefix ||
    to > line.text.length ||
    !isBlankRange(line.text, prefix, from) ||
    !isBlankRange(line.text, to, line.text.length)
  ) {
    return null;
  }
  let last = n;
  while (last + 1 < lines.length && QUOTE_LINE.test(lines[last + 1]!.text)) last++;
  const quoted: string[] = [];
  for (let k = n + 1; k <= last; k++) quoted.push(lines[k]!.text.replace(/^ {0,3}> ?/, ""));
  return {
    link: index,
    from: line.start,
    to: lines[last]!.start + lines[last]!.text.length,
    text: quoted.join("\n"),
  };
}

/**
 * Every link of a note body in body order (FORMAT.md §6.3). `body` is the note text after the
 * frontmatter; offsets are UTF-16 indices into it. Nothing in code spans, code blocks (also an
 * unclosed fence) or HTML blocks is a link.
 */
export function findLinks(body: string): LinkScan {
  if (!/[[<:w]/i.test(body)) return { notes: [], urls: [], quotes: [] };
  const lines = scanBody(body);
  const { runs, definitions } = buildLinkRuns(lines);
  const notes: NoteLink[] = [];
  const urls: UrlLink[] = [...definitions];
  for (const run of runs) {
    const r = scanRun(run.text);
    const at = (k: number): number => run.offsets[k]!;
    for (const n of r.notes) {
      notes.push({ from: at(n.from), to: at(n.to - 1) + 1, ...n.parts, quote: false });
    }
    for (const u of r.urls) {
      urls.push(urlLink(u.kind, at(u.from), at(u.to - 1) + 1, u.href, u.image, u.email));
    }
  }
  notes.sort((a, b) => a.from - b.from);
  urls.sort((a, b) => a.from - b.from);
  const quotes: QuoteBlock[] = [];
  const withQuotes = notes.map((link, index) => {
    const q = quoteOf(lines, body, link, index);
    if (!q) return link;
    quotes.push(q);
    return { ...link, quote: true };
  });
  return { notes: withQuotes, urls, quotes };
}

/** The note links of a body (`findLinks(body).notes`). */
export function findNoteLinks(body: string): NoteLink[] {
  return [...findLinks(body).notes];
}
