// Line splitting that keeps every byte (FORMAT.md §2.2). LF, CRLF and lone CR are
// line endings; nothing is normalized. Pure TypeScript: no DOM, Node or Electron APIs.

import type { LineEnding } from "./types";

/** One line of a text: `text` without its ending, `eol` = `""` only for a last line without one. */
export interface SourceLine {
  /** UTF-16 offset of the first character of the line. */
  readonly start: number;
  /** Line content without the line ending. */
  readonly text: string;
  readonly eol: "" | LineEnding;
}

/**
 * Splits `text` into lines keeping their endings. Joining `text + eol` of every
 * line gives `text` back exactly. An empty string gives no lines; a final line
 * ending does not produce an extra empty line.
 */
export function splitLines(text: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let start = 0;
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x0a) {
      lines.push({ start, text: text.slice(start, i), eol: "\n" });
      start = i + 1;
    } else if (c === 0x0d) {
      if (text.charCodeAt(i + 1) === 0x0a) {
        lines.push({ start, text: text.slice(start, i), eol: "\r\n" });
        i++;
      } else {
        lines.push({ start, text: text.slice(start, i), eol: "\r" });
      }
      start = i + 1;
    }
  }
  if (start < n) lines.push({ start, text: text.slice(start), eol: "" });
  return lines;
}

/** The first line ending in `text`, or LF when it has none (§2.2). */
export function firstLineEnding(text: string): LineEnding {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x0a) return "\n";
    if (c === 0x0d) return text.charCodeAt(i + 1) === 0x0a ? "\r\n" : "\r";
  }
  return "\n";
}

/** True when `text` ends with a line ending. */
export function hasFinalLineEnding(text: string): boolean {
  const c = text.charCodeAt(text.length - 1);
  return c === 0x0a || c === 0x0d;
}

/** True for a line that is empty or only spaces/tabs. */
export function isBlankLine(text: string): boolean {
  return /^[ \t]*$/.test(text);
}

/**
 * The 25 Unicode `White_Space` characters (FORMAT.md, Terms). Unlike JavaScript's
 * `trim`, this includes U+0085 and excludes U+FEFF.
 */
const WHITESPACE_CLASS = "\t\n\v\f\r \u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000";
const LEADING_WHITESPACE = new RegExp(`^[${WHITESPACE_CLASS}]+`);
const WHITESPACE_CHAR = new RegExp(`^[${WHITESPACE_CLASS}]$`);

/** True when `ch` (one UTF-16 code unit) is one of the 25 whitespace characters. */
export function isWhitespace(ch: string | undefined): boolean {
  return ch !== undefined && WHITESPACE_CHAR.test(ch);
}

/** Removes whitespace (Terms) at both ends. Linear in the length of `text`. */
export function trimWhitespace(text: string): string {
  let end = text.length;
  while (end > 0 && isWhitespace(text[end - 1])) end--;
  return text.slice(0, end).replace(LEADING_WHITESPACE, "");
}
