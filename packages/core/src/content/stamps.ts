// Resolve stamps (FORMAT.md §6.4): ` ✅ <time>` next to a checked task or a resolved label.
// Syntax only; which item a stamp belongs to is decided by checkboxes.ts and labels.ts.
// Pure TypeScript: no DOM, Node or Electron APIs.

import { codeSpanEnds, isAsciiPunctuation } from "../links/syntax";

/** The stamp mark, U+2705. */
export const STAMP_MARK = "✅";
const VARIATION_SELECTOR = "️";

/** A stamp in a text: body offsets, `from` = its first space or tab, `to` = end of its time. */
export interface StampSpan {
  readonly from: number;
  readonly timeFrom: number;
  readonly to: number;
  /** The time as written. */
  readonly time: string;
}

const isBlank = (c: string | undefined): boolean => c === " " || c === "\t";
const isDigit = (c: string | undefined): boolean => c !== undefined && c >= "0" && c <= "9";
const isAsciiAlnum = (c: string | undefined): boolean =>
  c !== undefined && ((c >= "0" && c <= "9") || (c >= "a" && c <= "z") || (c >= "A" && c <= "Z"));

function digits(s: string, i: number, n: number): boolean {
  for (let k = 0; k < n; k++) if (!isDigit(s[i + k])) return false;
  return true;
}

/**
 * End index of the longest time at `i`: `YYYY-MM-DD` optionally followed by
 * `THH:MM:SS[.fff](Z|+HH:MM)` (ASCII digits only), or -1.
 */
export function matchStampTime(s: string, i: number): number {
  if (!digits(s, i, 4) || s[i + 4] !== "-" || !digits(s, i + 5, 2)) return -1;
  if (s[i + 7] !== "-" || !digits(s, i + 8, 2)) return -1;
  const date = i + 10;
  if (s[date] === "T" && digits(s, date + 1, 2) && s[date + 3] === ":") {
    if (digits(s, date + 4, 2) && s[date + 6] === ":" && digits(s, date + 7, 2)) {
      let k = date + 9;
      if (s[k] === "." && isDigit(s[k + 1])) {
        k++;
        while (isDigit(s[k])) k++;
      }
      if (s[k] === "Z") return k + 1;
      if (
        (s[k] === "+" || s[k] === "-") &&
        digits(s, k + 1, 2) &&
        s[k + 3] === ":" &&
        digits(s, k + 4, 2)
      ) {
        return k + 6;
      }
    }
  }
  return date;
}

/** True when `t` is exactly a stamp time (a date or a date-time with an offset). */
export function isStampTime(t: string): boolean {
  return matchStampTime(t, 0) === t.length;
}

/**
 * The stamp whose first space or tab is at `from` in `s` (spaces and tabs, the mark, spaces and tabs,
 * a time, then the end of the text or a character that is not an ASCII letter or digit), or null.
 * Whether the text lies in a code span is for the caller to decide.
 */
export function stampFrom(s: string, from: number): StampSpan | null {
  let i = from;
  while (isBlank(s[i])) i++;
  if (i === from || !s.startsWith(STAMP_MARK, i)) return null;
  i += STAMP_MARK.length;
  if (s[i] === VARIATION_SELECTOR) i++;
  const gap = i;
  while (isBlank(s[i])) i++;
  if (i === gap) return null;
  const end = matchStampTime(s, i);
  if (end === -1 || isAsciiAlnum(s[end])) return null;
  return { from, timeFrom: i, to: end, time: s.slice(i, end) };
}

/** Every stamp of `s` that starts at or after `min` and whose mark `inCode` does not reject, in order. */
export function stampsIn(
  s: string,
  min = 0,
  inCode: (markAt: number) => boolean = () => false,
): StampSpan[] {
  const out: StampSpan[] = [];
  for (let m = s.indexOf(STAMP_MARK, min); m !== -1; m = s.indexOf(STAMP_MARK, m + 1)) {
    let from = m;
    while (from > min && isBlank(s[from - 1])) from--;
    if (from === m || inCode(m)) continue;
    const st = stampFrom(s, from);
    if (st) out.push(st);
  }
  return out;
}

/**
 * `text` without the stamps outside code spans, each with its leading spaces and tabs (derived title,
 * FORMAT.md §3.5). Backslash escapes and code spans are copied unchanged.
 */
export function stripStamps(text: string): string {
  if (!text.includes(STAMP_MARK)) return text;
  const codeSpanEnd = codeSpanEnds(text);
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "\\" && isAsciiPunctuation(text[i + 1])) {
      out += text.slice(i, i + 2);
      i += 2;
    } else if (c === "`") {
      const end = codeSpanEnd(i);
      out += text.slice(i, end);
      i = end;
    } else if (isBlank(c)) {
      let j = i;
      while (isBlank(text[j])) j++;
      const st = stampFrom(text, i);
      if (st) i = st.to;
      else {
        out += text.slice(i, j);
        i = j;
      }
    } else {
      out += c;
      i++;
    }
  }
  return out;
}
