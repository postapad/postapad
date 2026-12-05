// Date mark syntax (FORMAT.md §6.7): ` 📅 <time>` (due) and ` 🛫 <time>` (start) at the end of a line.
// Syntax only; which line a mark belongs to is decided by dates.ts.
// Pure TypeScript: no DOM, Node or Electron APIs.

import { isDateOrDateTime } from "../format/constants";
import { codeSpanEnds, isAsciiPunctuation } from "../links/syntax";
import { matchStampTime, stampFrom, STAMP_MARK } from "./stamps";

/** The due sign, U+1F4C5. */
export const DUE_MARK = "📅";
/** The start sign, U+1F6EB. */
export const START_MARK = "🛫";
const VARIATION_SELECTOR = "️";

export type DateKind = "due" | "start";

/** A date mark of a text: `from` = its first space or tab, `to` = end of its time. */
export interface DateMarkSpan {
  readonly kind: DateKind;
  readonly from: number;
  readonly timeFrom: number;
  readonly to: number;
  /** The time as written. */
  readonly time: string;
}

export const isBlank = (c: string | undefined): boolean => c === " " || c === "\t";
const isAsciiAlnum = (c: string | undefined): boolean =>
  c !== undefined && ((c >= "0" && c <= "9") || (c >= "a" && c <= "z") || (c >= "A" && c <= "Z"));

export const SIGNS: readonly (readonly [string, DateKind])[] = [
  [DUE_MARK, "due"],
  [START_MARK, "start"],
];

/**
 * The date mark whose first space or tab is at `from` in `s` (spaces and tabs, a sign with an optional
 * U+FE0F, spaces and tabs, a time, then the end of the text or a character that is not an ASCII letter or
 * digit), or null. Whether the text lies in a code span is for the caller to decide.
 */
export function dateMarkFrom(s: string, from: number): DateMarkSpan | null {
  let i = from;
  while (isBlank(s[i])) i++;
  if (i === from) return null;
  const sign = SIGNS.find(([mark]) => s.startsWith(mark, i));
  if (!sign) return null;
  i += sign[0].length;
  if (s[i] === VARIATION_SELECTOR) i++;
  const gap = i;
  while (isBlank(s[i])) i++;
  if (i === gap) return null;
  const end = matchStampTime(s, i);
  if (end === -1 || isAsciiAlnum(s[end])) return null;
  return { kind: sign[1], from, timeFrom: i, to: end, time: s.slice(i, end) };
}

/**
 * `text` without the stamps (§6.4) and date marks (§6.7) outside code spans, each with its leading spaces
 * and tabs (derived title, §3.5). Backslash escapes and code spans are copied unchanged.
 */
export function stripMarks(text: string): string {
  if (!text.includes(STAMP_MARK) && !text.includes(DUE_MARK) && !text.includes(START_MARK)) {
    return text;
  }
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
      const mark = stampFrom(text, i) ?? dateMarkFrom(text, i);
      if (mark) i = mark.to;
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
