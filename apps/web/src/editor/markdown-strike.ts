// GFM strikethrough for the editor's Markdown parser, read by the same delimiter rule as the note format's own scan
// (core `tokenizeRun`, FORMAT.md §6.2), so Formatted mode and rich text strike through exactly what reads as
// resolved. The stock @lezer/markdown extension (MIT) differs in three ways: it counts Unicode symbols (`→`, `✓`,
// `₩`) as punctuation, where the format, like cmark-gfm, counts only the punctuation categories; it reads one UTF-16
// unit on each side instead of a code point; and it takes the last two tildes of a longer run (`~~~`) as a
// delimiter, where only a run of exactly two is one. Node names and styles are the stock ones. DOM-free.
import type { DelimiterType, MarkdownConfig } from "@lezer/markdown";
import { tags } from "@lezer/highlight";
import { isPunctuation } from "@postapad/core";

const StrikethroughDelim: DelimiterType = {
  resolve: "Strikethrough",
  mark: "StrikethroughMark",
};

const TILDE = 126;
const BACKSLASH = 92;

/** The code point ending right before `i`, or undefined at the start. */
function codePointBefore(s: string, i: number): number | undefined {
  if (i <= 0) return undefined;
  const lo = s.charCodeAt(i - 1);
  if (lo >= 0xdc00 && lo < 0xe000 && i >= 2) {
    const hi = s.charCodeAt(i - 2);
    if (hi >= 0xd800 && hi < 0xdc00) return s.codePointAt(i - 2);
  }
  return lo;
}

const isSpace = (cp: number | undefined): boolean =>
  cp === undefined || /\s/u.test(String.fromCodePoint(cp));
const isPunct = (cp: number | undefined): boolean => cp !== undefined && isPunctuation(cp);

/** Whether the tilde at `i - 1` belongs to the same run as `i` (it is not escaped by a backslash). */
function tildeRunBefore(s: string, i: number): boolean {
  if (s.charCodeAt(i - 1) !== TILDE) return false;
  let n = 0;
  while (s.charCodeAt(i - 2 - n) === BACKSLASH) n++;
  return n % 2 === 0;
}

export const GfmStrikethrough: MarkdownConfig = {
  defineNodes: [
    { name: "Strikethrough", style: { "Strikethrough/...": tags.strikethrough } },
    { name: "StrikethroughMark", style: tags.processingInstruction },
  ],
  parseInline: [
    {
      name: "Strikethrough",
      parse(cx, next, pos) {
        const s = cx.text;
        const i = pos - cx.offset;
        // Exactly two tildes: not part of a longer run on either side.
        if (next !== TILDE || s.charCodeAt(i + 1) !== TILDE || s.charCodeAt(i + 2) === TILDE)
          return -1;
        if (tildeRunBefore(s, i)) return -1;
        const before = codePointBefore(s, i);
        const after = s.codePointAt(i + 2);
        const canOpen = !isSpace(after) && (!isPunct(after) || isSpace(before) || isPunct(before));
        const canClose = !isSpace(before) && (!isPunct(before) || isSpace(after) || isPunct(after));
        return cx.addDelimiter(StrikethroughDelim, pos, pos + 2, canOpen, canClose);
      },
      after: "Emphasis",
    },
  ],
};
