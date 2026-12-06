// Derived title (FORMAT.md §3.5). English fallback `Untitled` is fixed, never
// translated (exports are UI-language independent). Pure TypeScript: no DOM, Node or Electron APIs.

import { isCodeNote } from "../format/accessors";
import { UNTITLED } from "../format/constants";
import type { ParsedNote } from "../format/parse";
import {
  autolinkAt,
  codeSpanEnds,
  noteLinkEnd,
  parseEmbedKind,
  parseNoteLinkInside,
  type NoteLinkParts,
} from "../links/syntax";
import { scanBody, type ScannedLine } from "./scan";
import { stripMarks } from "./date-marks";

export interface DeriveTitleOptions {
  /** Note in code mode: the first non-blank line, trimmed. */
  readonly code?: boolean;
}

/** What a note link shows: its text, else its target (the title, or the id). */
function linkDisplayText(p: NoteLinkParts): string {
  if (p.text !== null) return p.text;
  return p.target.kind === "id" ? p.target.id : p.target.title;
}

/**
 * Replaces each note link `[[target#anchor|text]]` (FORMAT.md §6.3) by its display text, kept in
 * `esc` so the markup rules below leave it alone. Backslash escapes, code spans and autolinks are
 * copied unchanged.
 */
function replaceNoteLinks(input: string, esc: string[]): string {
  if (!input.includes("[[")) return input;
  const codeSpanEnd = codeSpanEnds(input);
  let out = "";
  let i = 0;
  while (i < input.length) {
    const c = input[i]!;
    if (c === "\\") {
      out += input.slice(i, i + 2);
      i += 2;
    } else if (c === "`") {
      const end = codeSpanEnd(i);
      out += input.slice(i, end);
      i = end;
    } else if (c === "<") {
      const a = autolinkAt(input, i);
      const end = a ? a.end : i + 1;
      out += input.slice(i, end);
      i = end;
    } else if (c === "!" && input[i + 1] === "[" && input[i + 2] === "[") {
      // An embed `![[name]]` (§6.5) counts as its name, a note embed `![[ID|text]]` (§6.6) like a
      // note link: its text, else its id.
      const end = noteLinkEnd(input, i + 1);
      const kind = end === -1 ? null : parseEmbedKind(input.slice(i + 3, end - 2));
      if (kind !== null) {
        esc.push(kind.kind === "attachment" ? kind.name : (kind.text ?? kind.id));
        out += `${esc.length - 1}`;
        i = end;
      } else {
        out += "!";
        i++;
      }
    } else if (c === "[" && input[i + 1] === "[") {
      const end = noteLinkEnd(input, i);
      const parts = end === -1 ? null : parseNoteLinkInside(input.slice(i + 2, end - 2));
      if (parts) {
        esc.push(linkDisplayText(parts));
        out += `${esc.length - 1}`;
        i = end;
      } else {
        out += "[";
        i++;
      }
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

// The inline rules below are written out by hand instead of as regular expressions: a
// backtracking engine rescans the rest of the line from every unmatched opener (quadratic or
// worse on long runs of `[`, `` ` ``, `**`, `*`). Each rule keeps the leftmost-match, greedy and
// lazy behaviour of the pattern it replaces, in about linear time.

const isSpaceChar = (c: string | undefined): boolean => c === undefined || /\s/.test(c);
const isWordChar = (c: string | undefined): boolean => c !== undefined && /\w/.test(c);

/** Global replace: `f(i)` returns the end and replacement of a match starting at `i`, or null. */
function replaceAll(s: string, f: (i: number) => { end: number; rep: string } | null): string {
  let out = "";
  let copied = 0;
  let i = 0;
  while (i < s.length) {
    const m = f(i);
    if (m) {
      out += s.slice(copied, i) + m.rep;
      i = Math.max(m.end, i + 1);
      copied = i;
    } else i++;
  }
  return out + s.slice(copied);
}

/** First occurrence of one character at or after a position, for queries that mostly move forward. */
class NextChar {
  private from = 0;
  private found = -2;
  constructor(
    private readonly s: string,
    private readonly c: string,
  ) {}
  at(pos: number): number {
    if (pos >= this.from && this.found !== -2 && (this.found === -1 || this.found >= pos)) {
      return this.found;
    }
    this.from = pos;
    this.found = this.s.indexOf(this.c, pos);
    return this.found;
  }
}

/** `!?\[([^\]]*)\](\([^)]*\)|\[[^\]]*\])` -> text, for one of the four link and image forms. */
function bracketForm(s: string, image: boolean, paren: boolean): string {
  if (!s.includes("[")) return s;
  const closeText = new NextChar(s, "]");
  const closeTail = new NextChar(s, paren ? ")" : "]");
  const open = image ? "![" : "[";
  return replaceAll(s, (i) => {
    if (!s.startsWith(open, i)) return null;
    const from = i + open.length;
    const close = closeText.at(from);
    if (close === -1 || s[close + 1] !== (paren ? "(" : "[")) return null;
    const end = closeTail.at(close + 2);
    return end === -1 ? null : { end: end + 1, rep: s.slice(from, close) };
  });
}

/** ``(`+)([\s\S]*?[^`])\1(?!`)`` -> group 2. The closing run is the first backtick run of exactly the opener's length. */
function codeSpans(s: string): string {
  if (!s.includes("`")) return s;
  // Maximal backtick runs, grouped by length (starts ascending), each with a cursor.
  const byLen = new Map<number, { starts: number[]; cur: number }>();
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== "`") continue;
    let e = i + 1;
    while (s[e] === "`") e++;
    const entry = byLen.get(e - i);
    if (entry) entry.starts.push(i);
    else byLen.set(e - i, { starts: [i], cur: 0 });
    i = e - 1;
  }
  let runEnd = -1;
  return replaceAll(s, (i) => {
    if (s[i] !== "`") return null;
    if (i < runEnd) return null; // inside a run that already failed: shorter openers fail too
    let e = i + 1;
    while (s[e] === "`") e++;
    for (let n = e - i; n >= 1; n--) {
      const entry = byLen.get(n);
      if (!entry) continue;
      while (entry.cur < entry.starts.length && entry.starts[entry.cur]! <= e) entry.cur++;
      const p = entry.starts[entry.cur];
      if (p !== undefined) return { end: p + n, rep: s.slice(i + n, p) };
    }
    runEnd = e;
    return null;
  });
}

/** `(\*\*|__)(?=\S)([\s\S]*?\S)\1` -> group 2. */
function boldPass(s: string): string {
  if (!s.includes("**") && !s.includes("__")) return s;
  const lists = new Map<string, { at: number[]; cur: number }>();
  const candidates = (marker: string): { at: number[]; cur: number } => {
    let l = lists.get(marker);
    if (!l) {
      const at: number[] = [];
      for (let p = s.indexOf(marker, 1); p !== -1; p = s.indexOf(marker, p + 1)) {
        if (!isSpaceChar(s[p - 1])) at.push(p);
      }
      l = { at, cur: 0 };
      lists.set(marker, l);
    }
    return l;
  };
  return replaceAll(s, (i) => {
    const marker = s.startsWith("**", i) ? "**" : s.startsWith("__", i) ? "__" : null;
    if (marker === null) return null;
    const a = i + 2;
    if (a >= s.length || isSpaceChar(s[a])) return null;
    const l = candidates(marker);
    while (l.cur < l.at.length && l.at[l.cur]! <= a) l.cur++;
    const p = l.at[l.cur];
    return p === undefined ? null : { end: p + 2, rep: s.slice(a, p) };
  });
}

/** `(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?![\w*])` (and the `_` twin) -> `$1$2`. */
function italicPass(s: string, m: "*" | "_"): string {
  if (!s.includes(m)) return s;
  const next = new NextChar(s, m);
  const tryAt = (g1: string, star: number): { end: number; rep: string } | null => {
    if (s[star] !== m) return null;
    const a = star + 1;
    if (a >= s.length || isSpaceChar(s[a])) return null;
    const t = next.at(a);
    if (t === -1) return null;
    // The content is [^m]*? then one non-space character, then the closing m. Only the
    // character before the first m after `a`, or that m itself, can be the last content character.
    if (t > a && !isSpaceChar(s[t - 1])) {
      const after = s[t + 1];
      if (after === undefined || !(isWordChar(after) || after === m)) {
        return { end: t + 1, rep: g1 + s.slice(a, t) };
      }
    }
    if (s[t + 1] === m) {
      const after = s[t + 2];
      if (after === undefined || !(isWordChar(after) || after === m)) {
        return { end: t + 2, rep: g1 + s.slice(a, t + 1) };
      }
    }
    return null;
  };
  return replaceAll(s, (i) => {
    if (i === 0) {
      const r = tryAt("", 0);
      if (r) return r;
    }
    const c = s[i]!;
    return isWordChar(c) || c === m ? null : tryAt(c, i + 1);
  });
}

/** Removes inline Markdown markup; a note link becomes its display text; label brackets stay (they are text). */
export function stripInlineMarkup(input: string): string {
  // Protect backslash escapes from the rules below; restored at the end.
  const esc: string[] = [];
  let s = replaceNoteLinks(input, esc).replace(/\\([!-/:-@[-`{-~])/g, (_m, c: string) => {
    esc.push(c);
    return `\uE000${esc.length - 1}\uE001`;
  });
  s = s.replace(/<(https?:\/\/[^<>\s]+|[^<>\s@]+@[^<>\s]+)>/g, "$1"); // autolinks
  s = s.replace(/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/g, ""); // inline HTML
  s = bracketForm(s, true, true); // images
  s = bracketForm(s, true, false);
  s = bracketForm(s, false, true); // inline links
  s = bracketForm(s, false, false); // reference links
  s = codeSpans(s);
  s = s.replace(/~~([^~]+)~~/g, "$1");
  s = boldPass(s);
  s = italicPass(s, "*");
  s = italicPass(s, "_");
  s = s.replace(/(\d+)/g, (_m, n: string) => esc[Number(n)]!);
  return s.replace(/\s+/g, " ").trim();
}

const isBlankChar = (c: string | undefined): boolean => c === " " || c === "\t";

/**
 * A heading's text without its closing sequence: `[ \t]+#+[ \t]*$` removed, then `^#+[ \t]*$`.
 * Scanned from the end by hand: the regular expression retries every space or tab of a long
 * run as a start and rescans the rest of the run each time (quadratic).
 */
export function stripClosingHashes(input: string): string {
  let t = input;
  let end = t.length;
  while (end > 0 && isBlankChar(t[end - 1])) end--;
  let hashes = end;
  while (hashes > 0 && t[hashes - 1] === "#") hashes--;
  if (hashes < end && isBlankChar(t[hashes - 1])) {
    let from = hashes;
    while (from > 0 && isBlankChar(t[from - 1])) from--;
    t = t.slice(0, from);
  }
  let k = 0;
  while (t[k] === "#") k++;
  if (k === 0) return t;
  while (isBlankChar(t[k])) k++;
  return k === t.length ? "" : t;
}

export function lineTitleText(l: ScannedLine): string {
  if (l.taskFrom >= 0) {
    // The space after a task marker can be a stamp's leading space (`- [x] ✅ <time>`).
    return stripInlineMarkup(stripMarks(l.text.slice(l.taskFrom + 3)).replace(/^[ \t]+/, ""));
  }
  let t = l.text.slice(l.inlineFrom);
  if (l.kind === "heading") t = stripClosingHashes(t);
  return stripInlineMarkup(stripMarks(t));
}

/**
 * The display title taken from a body: the first line of the first heading or
 * paragraph (also inside lists and block quotes), markup removed; code blocks,
 * thematic breaks, HTML blocks and tables are skipped. `Untitled` when none.
 */
export function deriveTitle(body: string, options: DeriveTitleOptions = {}): string {
  const lines = scanBody(body);
  if (options.code === true) {
    for (const l of lines) if (l.kind !== "blank") return l.text.trim();
    return UNTITLED;
  }
  for (const l of lines) {
    if (l.kind !== "text" && l.kind !== "heading") continue;
    const t = lineTitleText(l);
    if (t !== "") return t;
  }
  return UNTITLED;
}

/** The title to show: `title` from the frontmatter unless absent/blank, else derived from the body. */
export function displayTitle(note: ParsedNote): string {
  const title = note.metadata.known.title;
  if (title !== undefined && title.trim() !== "") return title;
  return deriveTitle(note.source.body, { code: isCodeNote(note.metadata.known) });
}
