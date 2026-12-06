// Note link grammar and URL rules of docs/FORMAT.md §6.3 that work on one run of inline text:
// `[[target#anchor|text]]`, embeds `![[name]]` (§6.5), autolinks, inline link destinations, bare
// URLs, writing a link or an embed.
// Pure TypeScript: no DOM, Node or Electron APIs.

import { ULID_PATTERN } from "../format/constants";
import { isWhitespace, trimWhitespace } from "../format/lines";
import type { Ulid } from "../format/types";
import type { NoteLinkTarget } from "./types";

/** Deepest nesting of parentheses inside an unbracketed link destination (as CommonMark). */
const MAX_DESTINATION_DEPTH = 32;

/** ASCII punctuation: the characters a backslash escapes (CommonMark). */
export const isAsciiPunctuation = (c: string | undefined): boolean =>
  c !== undefined && /^[!-/:-@[-`{-~]$/.test(c);

/** Removes backslash escapes (a backslash before ASCII punctuation). Other backslashes stay. */
export function unescapeMarkdown(s: string): string {
  return s.replace(/\\([!-/:-@[-`{-~])/g, "$1");
}

/** Index of the first `ch` in `s` not escaped by a backslash, or -1. */
function unescapedIndex(s: string, ch: string): number {
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && isAsciiPunctuation(s[i + 1])) i++;
    else if (s[i] === ch) return i;
  }
  return -1;
}

/**
 * Code span ends in `s`: the returned function gives, for backticks starting at `i`, the index
 * after the closing backtick run of the same length, or `i + n` when the span is never closed.
 * The backtick runs are indexed once, so a line of many unclosed runs stays linear.
 */
export function codeSpanEnds(s: string): (i: number) => number {
  let runs: Map<number, number[]> | null = null;
  return (i) => {
    let n = 1;
    while (s[i + n] === "`") n++;
    if (runs === null) {
      runs = new Map();
      for (let j = 0; j < s.length;) {
        if (s[j] !== "`") {
          j++;
          continue;
        }
        let m = 1;
        while (s[j + m] === "`") m++;
        const starts = runs.get(m);
        if (starts) starts.push(j);
        else runs.set(m, [j]);
        j += m;
      }
    }
    // The first run of exactly `n` backticks that starts after the opening run.
    const starts = runs.get(n) ?? [];
    let lo = 0;
    let hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (starts[mid]! < i + n) lo = mid + 1;
      else hi = mid;
    }
    return lo < starts.length ? starts[lo]! + n : i + n;
  };
}

/** The parts of a note link's inside (the text between `[[` and `]]`). */
export interface NoteLinkParts {
  readonly target: NoteLinkTarget;
  readonly anchor: string | null;
  readonly text: string | null;
}

/** Splits and classifies the inside of `[[...]]`; `null` when the target is empty (not a link). */
export function parseNoteLinkInside(inside: string): NoteLinkParts | null {
  const bar = unescapedIndex(inside, "|");
  const targetPart = bar === -1 ? inside : inside.slice(0, bar);
  const textPart = bar === -1 ? null : inside.slice(bar + 1);
  const hash = unescapedIndex(targetPart, "#");
  const name = trimWhitespace(
    unescapeMarkdown(hash === -1 ? targetPart : targetPart.slice(0, hash)),
  );
  if (name === "") return null;
  const anchor = hash === -1 ? "" : trimWhitespace(unescapeMarkdown(targetPart.slice(hash + 1)));
  const text = textPart === null ? "" : trimWhitespace(unescapeMarkdown(textPart));
  const target: NoteLinkTarget = ULID_PATTERN.test(name)
    ? { kind: "id", id: name.toUpperCase() as Ulid }
    : { kind: "title", title: name };
  return { target, anchor: anchor === "" ? null : anchor, text: text === "" ? null : text };
}

/**
 * The attachment name of an embed's inside (the text between `![[` and `]]`, FORMAT.md §6.5):
 * escapes removed, trimmed; `null` when empty (then the text is not an embed). `|` and `#` are
 * part of the name.
 */
export function parseEmbedInside(inside: string): string | null {
  const name = trimWhitespace(unescapeMarkdown(inside));
  return name === "" ? null : name;
}

/** What the inside of `![[...]]` is: a note embed (FORMAT.md §6.6) or an attachment embed (§6.5). */
export type EmbedInside =
  | {
      readonly kind: "note";
      /** Upper-case ULID. */
      readonly id: Ulid;
      readonly anchor: string | null;
      readonly text: string | null;
    }
  | { readonly kind: "attachment"; readonly name: string };

/**
 * Classifies the inside of an embed (FORMAT.md §6.5): read as the inside of a note link, a ULID
 * target makes a note embed; anything else is the name of an attachment. `null` when it is empty.
 */
export function parseEmbedKind(inside: string): EmbedInside | null {
  const parts = parseNoteLinkInside(inside);
  if (parts !== null && parts.target.kind === "id") {
    return { kind: "note", id: parts.target.id, anchor: parts.anchor, text: parts.text };
  }
  const name = parseEmbedInside(inside);
  return name === null ? null : { kind: "attachment", name };
}

/**
 * Index just after the closing `]]` of a note link whose `[[` starts at `i`, or -1.
 * The inside may not contain a line break or an unescaped `[` or `]`.
 */
export function noteLinkEnd(s: string, i: number): number {
  if (s[i] !== "[" || s[i + 1] !== "[") return -1;
  for (let j = i + 2; j < s.length; j++) {
    const c = s[j]!;
    if (c === "\\" && isAsciiPunctuation(s[j + 1])) j++;
    else if (c === "\n" || c === "\r" || c === "[") return -1;
    else if (c === "]") return s[j + 1] === "]" ? j + 2 : -1;
  }
  return -1;
}

// eslint-disable-next-line no-control-regex -- CommonMark: no ASCII control character or space in an autolink
const AUTOLINK_URI = /^<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\x00-\x20\x7F<>]*)>/;
const AUTOLINK_EMAIL =
  /^<([A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)>/;

/** An autolink `<scheme:...>` or `<user@host>` starting at `i`. */
export function autolinkAt(
  s: string,
  i: number,
): { end: number; href: string; email: boolean } | null {
  if (s[i] !== "<") return null;
  const rest = s.slice(i, i + 4096);
  const u = AUTOLINK_URI.exec(rest);
  if (u) return { end: i + u[0].length, href: u[1]!, email: false };
  const e = AUTOLINK_EMAIL.exec(rest);
  if (e) return { end: i + e[0].length, href: e[1]!, email: true };
  return null;
}

/** Skips spaces and tabs and at most one line break. */
function skipSpace(s: string, p: number): number {
  while (s[p] === " " || s[p] === "\t") p++;
  if (s[p] === "\n") {
    p++;
    while (s[p] === " " || s[p] === "\t") p++;
  }
  return p;
}

/**
 * The destination of an inline link whose `(` is at `open`: `(dest)`, `(<dest>)`,
 * `(dest "title")`. Returns the raw destination and the index after `)`, or `null`.
 */
export function inlineDestination(s: string, open: number): { raw: string; end: number } | null {
  if (s[open] !== "(") return null;
  let p = skipSpace(s, open + 1);
  let raw = "";
  if (s[p] === "<") {
    const start = p + 1;
    for (p = start; ; p++) {
      const c = s[p];
      if (c === undefined || c === "\n" || c === "<") return null;
      if (c === "\\" && isAsciiPunctuation(s[p + 1])) p++;
      else if (c === ">") break;
    }
    raw = s.slice(start, p);
    p++;
  } else {
    const start = p;
    let depth = 0;
    for (; p < s.length; p++) {
      const c = s[p]!;
      if (c === "\\" && isAsciiPunctuation(s[p + 1])) {
        p++;
        continue;
      }
      // eslint-disable-next-line no-control-regex -- CommonMark: a destination has no control characters
      if (c === " " || c === "\t" || c === "\n" || /[\x00-\x1F\x7F]/.test(c)) break;
      if (c === "(") {
        if (++depth > MAX_DESTINATION_DEPTH) return null;
      } else if (c === ")") {
        if (depth === 0) break;
        depth--;
      }
    }
    if (depth !== 0) return null;
    raw = s.slice(start, p);
  }
  const beforeTitle = p;
  p = skipSpace(s, p);
  const q = s[p];
  if ((q === '"' || q === "'" || q === "(") && p > beforeTitle) {
    const close = q === "(" ? ")" : q;
    for (p++; ; p++) {
      const c = s[p];
      if (c === undefined) return null;
      if (c === "\\" && isAsciiPunctuation(s[p + 1])) p++;
      else if (c === close) break;
      else if (q === "(" && c === "(") return null;
    }
    p = skipSpace(s, p + 1);
  }
  if (s[p] !== ")") return null;
  return { raw, end: p + 1 };
}

/** Characters before a bare URL that allow it (GFM): none (run start), whitespace, `*`, `_`, `~`, `(`. */
export function bareUrlBoundary(prev: string | undefined): boolean {
  return prev === undefined || isWhitespace(prev) || /^[*_~(]$/.test(prev);
}

const BARE_START = /^(?:[Hh][Tt][Tt][Pp][Ss]?:\/\/|www\.)/;

function validDomain(domain: string): boolean {
  const parts = domain.split(".");
  if (parts.length < 2) return false;
  const last = parts.slice(-2);
  return last.every((p) => p !== "" && !p.includes("_"));
}

/** Characters GFM removes from the end of a bare URL (besides `)` and an entity). */
const isTrailingPunctuation = (c: string | undefined): boolean =>
  c !== undefined && /^[?!.,:*_~'"]$/.test(c);

/**
 * What `bareUrlEnd` learned about the current host run and URL token of one run of text, so
 * that the many bare URL starts a long run can have are each examined in constant time.
 */
export interface BareUrlMemo {
  /** Host run `[runFrom, runTo)` found with `runLimit`; -1 when none yet. */
  runFrom: number;
  runTo: number;
  runLimit: number;
  /** `runTo` without the trailing `.` and `_` of the run. */
  runTrimmed: number;
  /** The last and the second last `.` in `[runFrom, runTrimmed)`, or -1. */
  dot1: number;
  dot2: number;
  /** The parts between `dot2`, `dot1` and `runTrimmed` are non-empty and without `_`. */
  tailOk: boolean;
  /** URL token `[tokenFrom, tokenTo)` (up to whitespace, `<`, a backtick or `tokenLimit`). */
  tokenFrom: number;
  tokenTo: number;
  tokenLimit: number;
  /** Where removing trailing punctuation from `tokenTo` stops when every `)` is removed; -1 until known. */
  tokenSoftEnd: number;
}

export function newBareUrlMemo(): BareUrlMemo {
  return {
    runFrom: -1,
    runTo: -1,
    runLimit: -1,
    runTrimmed: -1,
    dot1: -1,
    dot2: -1,
    tailOk: false,
    tokenFrom: -1,
    tokenTo: -1,
    tokenLimit: -1,
    tokenSoftEnd: -1,
  };
}

/** Index of the `&` of an entity-like `&name;` whose `;` is at `semi`, with `&` after `from`, or -1. */
function entityStart(s: string, semi: number, from: number): number {
  let k = semi;
  while (k > from && /^[A-Za-z0-9]$/.test(s[k - 1]!)) k--;
  return k < semi && k > from && s[k - 1] === "&" ? k - 1 : -1;
}

/**
 * A bare URL starting at `i` (the boundary is checked by the caller): `http://`, `https://`
 * (scheme in any case) or `www.`, a valid domain, up to whitespace, `<`, a backtick or `limit`,
 * then trailing punctuation removed as GFM does. Returns the end index or -1. `memo` is shared
 * by the calls for one run of text, which must come with increasing `i`.
 *
 * The domain is the host run (`.`, `-`, `_` and host characters) up to the end of the URL. It
 * is valid only if the run without its trailing `.` and `_` is valid and the URL does not
 * extend past those (they can be removed only as trailing punctuation). Inside that part
 * there is no parenthesis, so every `)` after the run is then removed too: whether the URL
 * reaches back to the run depends on the token alone, not on where the URL starts.
 */
export function bareUrlEnd(s: string, i: number, limit: number, memo: BareUrlMemo): number {
  const m = BARE_START.exec(s.slice(i, i + 8));
  if (!m) return -1;
  const hostStart = i + m[0].length - (m[0] === "www." ? 4 : 0);
  if (hostStart >= limit) return -1;
  if (!(memo.runLimit === limit && memo.runFrom <= hostStart && hostStart < memo.runTo)) {
    let run = hostStart;
    while (run < limit && isHostRunChar(s[run]!)) run++;
    let trimmed = run;
    while (trimmed > hostStart && (s[trimmed - 1] === "." || s[trimmed - 1] === "_")) trimmed--;
    let dot1 = trimmed - 1;
    while (dot1 >= hostStart && s[dot1] !== ".") dot1--;
    let dot2 = dot1 - 1;
    while (dot2 >= hostStart && s[dot2] !== ".") dot2--;
    if (dot1 < hostStart) dot1 = -1;
    if (dot2 < hostStart) dot2 = -1;
    memo.runFrom = hostStart;
    memo.runTo = run;
    memo.runLimit = limit;
    memo.runTrimmed = trimmed;
    memo.dot1 = dot1;
    memo.dot2 = dot2;
    memo.tailOk = dot2 !== -1 && validDomain(s.slice(dot2 + 1, trimmed));
  }
  const trimmed = Math.max(memo.runTrimmed, hostStart);
  // Valid host run: at least two parts, the last two non-empty and without `_`.
  const valid =
    memo.dot1 < hostStart
      ? false
      : memo.dot2 >= hostStart
        ? memo.tailOk
        : validDomain(s.slice(hostStart, trimmed));
  if (!valid) return -1;

  if (!(memo.tokenLimit === limit && memo.tokenFrom <= i && i < memo.tokenTo)) {
    let to = i;
    while (to < limit && !isWhitespace(s[to]) && s[to] !== "<" && s[to] !== "`") to++;
    memo.tokenFrom = i;
    memo.tokenTo = to;
    memo.tokenLimit = limit;
    memo.tokenSoftEnd = -1;
  }

  if (trimmed < memo.runTo) {
    // The run ends with `.` or `_`: the URL must end exactly at `trimmed`.
    if (memo.tokenSoftEnd === -1) {
      let end = memo.tokenTo;
      for (;;) {
        const last = s[end - 1];
        if (isTrailingPunctuation(last) || last === ")") end--;
        else if (last === ";") {
          const amp = entityStart(s, end - 1, memo.tokenFrom);
          if (amp === -1) break;
          end = amp;
        } else break;
        if (end <= memo.tokenFrom) break;
      }
      memo.tokenSoftEnd = end;
    }
    return memo.tokenSoftEnd === trimmed ? trimmed : -1;
  }

  let end = memo.tokenTo;
  let opens = 0;
  let closes = 0;
  for (let k = i; k < end; k++) {
    if (s[k] === "(") opens++;
    else if (s[k] === ")") closes++;
  }
  for (;;) {
    const last = s[end - 1]!;
    if (isTrailingPunctuation(last)) end--;
    else if (last === ")") {
      if (closes > opens) {
        end--;
        closes--;
      } else break;
    } else if (last === ";") {
      const amp = entityStart(s, end - 1, i);
      if (amp === -1) break;
      end = amp;
    } else break;
    if (end <= i) return -1;
  }
  let h = Math.min(hostStart, end);
  while (h < end && isHostRunChar(s[h]!)) h++;
  if (!validDomain(s.slice(Math.min(hostStart, end), h))) return -1;
  return end;
}

/** ASCII letter or digit, or any non-ASCII character that is not whitespace. */
function isHostChar(c: string): boolean {
  return /^[A-Za-z0-9]$/.test(c) || (c.charCodeAt(0) > 0x7f && !isWhitespace(c));
}

/** A character of the host part of a bare URL: `.`, `-`, `_` or a host character. */
function isHostRunChar(c: string): boolean {
  return c === "." || c === "-" || c === "_" || isHostChar(c);
}

/** A URL Postapad may open (outside the app window): `http://`, `https://` or `mailto:`, no control characters. */
export function isOpenableUrl(url: string): boolean {
  // eslint-disable-next-line no-control-regex -- a URL with a control character is never opened
  return /^(?:https?:\/\/|mailto:)/i.test(url) && !/[\x00-\x1F\x7F-\x9F]/.test(url);
}

// Line breaks: CR LF, LF, CR, NEL (U+0085), LINE SEPARATOR (U+2028), PARAGRAPH SEPARATOR (U+2029).
const LINE_BREAK = new RegExp(
  `${String.fromCharCode(0x0d, 0x0a)}|[${String.fromCharCode(0x0a, 0x0d, 0x85, 0x2028, 0x2029)}]`,
  "g",
);

/** Escapes text for use inside `[[...]]` (FORMAT.md §6.3.3). `part` decides which characters end it. */
function escapeLinkPart(s: string, part: "target" | "text", table: boolean): string {
  const t = trimWhitespace(s.replace(LINE_BREAK, " "));
  const special = part === "target" ? /[\\[\]`<|#]/g : /[\\[\]`<]/g;
  const out = t.replace(special, (c) => `\\${c}`);
  // GFM reads every `\|` of a table row as `|` before inline parsing, so each `|` gets one more backslash.
  return table ? out.replace(/\|/g, "\\|") : out;
}

export interface FormatNoteLinkOptions {
  /** Display text; omitted, `null` or blank gives `[[ID]]`. */
  readonly text?: string | null;
  /** Heading anchor. */
  readonly anchor?: string | null;
  /** The link goes into a GFM table row: `|` is written `\|`. */
  readonly table?: boolean;
}

/** Writes an id link `[[ID#anchor|text]]` the way Postapad writes it (FORMAT.md §6.3.3). */
export function formatNoteLink(id: string, options: FormatNoteLinkOptions = {}): string {
  if (!ULID_PATTERN.test(id)) throw new RangeError("formatNoteLink: id is not a ULID");
  const table = options.table === true;
  const anchor = options.anchor == null ? "" : escapeLinkPart(options.anchor, "target", table);
  const text = options.text == null ? "" : escapeLinkPart(options.text, "text", table);
  const sep = table ? "\\|" : "|";
  return `[[${id.toUpperCase()}${anchor === "" ? "" : `#${anchor}`}${text === "" ? "" : sep + text}]]`;
}

/**
 * Writes a quote of a note (FORMAT.md §6.3.2): `> [[ID|title]]`, then each line of `quoted`
 * as `> line` (`>` for an empty line), each followed by `lineEnding`. The caller adds a blank
 * line and the comment after it.
 */
export function formatQuote(
  id: string,
  title: string | null,
  quoted: string,
  lineEnding: "\n" | "\r\n" | "\r" = "\n",
): string {
  const lines = quoted === "" ? [] : quoted.split(/\r\n|\n|\r/);
  let out = `> ${formatNoteLink(id, { text: title })}${lineEnding}`;
  for (const l of lines) out += (l === "" ? ">" : `> ${l}`) + lineEnding;
  return out;
}

/**
 * Writes the embed of attachment `name` (FORMAT.md §6.5): `![[name]]` with `\`, `[`, `]`, backtick
 * and `<` escaped by a backslash, and the first `#` too when a ULID precedes it (so the embed is
 * not a note embed, §6.6). Throws a RangeError when the name would not read back as itself:
 * empty, with whitespace (Terms) at either end, or with a CR or LF.
 */
export function formatEmbed(name: string): string {
  if (name === "" || trimWhitespace(name) !== name || /[\r\n]/.test(name))
    throw new RangeError("formatEmbed: the name would not read back");
  const escaped = name.replace(/[\\[\]`<]/g, (c) => `\\${c}`);
  // A ULID before the first `#` would read as a note embed: that `#` is escaped (the name is kept).
  const hash = name.indexOf("#");
  if (hash !== -1 && ULID_PATTERN.test(trimWhitespace(name.slice(0, hash)))) {
    const at = escaped.indexOf("#");
    return `![[${escaped.slice(0, at)}\\${escaped.slice(at)}]]`;
  }
  return `![[${escaped}]]`;
}
