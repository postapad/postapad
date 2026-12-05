// Note link grammar and URL rules of docs/FORMAT.md §6.3 that work on one run of inline text:
// `[[target#anchor|text]]`, autolinks, inline link destinations, bare URLs, writing a link.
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

/** End of a code span opened by the backticks at `i`, or `i + n` when it is never closed. */
export function codeSpanEnd(s: string, i: number): number {
  let n = 1;
  while (s[i + n] === "`") n++;
  for (let j = i + n; j < s.length;) {
    if (s[j] === "`") {
      let m = 1;
      while (s[j + m] === "`") m++;
      if (m === n) return j + m;
      j += m;
    } else j++;
  }
  return i + n;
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

/**
 * A bare URL starting at `i` (the boundary is checked by the caller): `http://`, `https://`
 * (scheme in any case) or `www.`, a valid domain, up to whitespace, `<`, a backtick or `limit`,
 * then trailing punctuation removed as GFM does. Returns the end index or -1.
 */
export function bareUrlEnd(s: string, i: number, limit: number): number {
  const m = BARE_START.exec(s.slice(i, i + 8));
  if (!m) return -1;
  const hostStart = i + m[0].length - (m[0] === "www." ? 4 : 0);
  // A valid host is the host run without its trailing `.` and `_`, so a run that is not valid
  // is refused before looking for the end of the URL (keeps a long line linear).
  let run = Math.min(hostStart, limit);
  while (run < limit && isHostRunChar(s[run]!)) run++;
  let trimmed = run;
  while (trimmed > hostStart && (s[trimmed - 1] === "." || s[trimmed - 1] === "_")) trimmed--;
  if (
    !validDomain(s.slice(Math.min(hostStart, limit), Math.max(trimmed, Math.min(hostStart, limit))))
  ) {
    return -1;
  }
  let end = i;
  while (end < limit && !isWhitespace(s[end]) && s[end] !== "<" && s[end] !== "`") end++;
  let opens = 0;
  let closes = 0;
  for (let k = i; k < end; k++) {
    if (s[k] === "(") opens++;
    else if (s[k] === ")") closes++;
  }
  for (;;) {
    const last = s[end - 1]!;
    if (/^[?!.,:*_~'"]$/.test(last)) end--;
    else if (last === ")") {
      if (closes > opens) {
        end--;
        closes--;
      } else break;
    } else if (last === ";") {
      let k = end - 1;
      while (k > i && /^[A-Za-z0-9]$/.test(s[k - 1]!)) k--;
      if (k < end - 1 && k > i && s[k - 1] === "&") end = k - 1;
      else break;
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
