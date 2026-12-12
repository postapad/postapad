// `*` / `**` emphasis next to CJK text. CommonMark's flanking rule needs a space or punctuation outside a run that
// touches punctuation inside, which Korean, Japanese and Chinese writing does not have: `**ITP(약어)**이자` has a
// particle right after the closing `**`, so the stock rule leaves it plain. Next to a CJK character the rule is
// relaxed (the amendment CJK-friendly Markdown renderers use): a run preceded (to open) or followed (to close) by a
// CJK character may flank across punctuation. Only `*` runs with a CJK character right beside them are decided here;
// every other run, all `_` runs and `~~` stay on the stock rules. Display only: the text is never changed. DOM-free.
import { InlineContext, type MarkdownConfig } from "@lezer/markdown";
import { isCjk } from "@postapad/core";

const STAR = 42;
// The punctuation set of @lezer/markdown's own rule, so a run without CJK neighbours reads exactly as before.
const PUNCT = /[\p{S}\p{P}]/u;

const lastCodePoint = (s: string): number | undefined => {
  if (s === "") return undefined;
  const lo = s.charCodeAt(s.length - 1);
  if (lo >= 0xdc00 && lo < 0xe000 && s.length >= 2) {
    const hi = s.charCodeAt(s.length - 2);
    if (hi >= 0xd800 && hi < 0xdc00) return s.codePointAt(s.length - 2);
  }
  return lo;
};

const isSpace = (cp: number | undefined): boolean =>
  cp === undefined || /\s/u.test(String.fromCodePoint(cp));
const isPunct = (cp: number | undefined): boolean =>
  cp !== undefined && PUNCT.test(String.fromCodePoint(cp));
const cjk = (cp: number | undefined): boolean => cp !== undefined && isCjk(cp);

/** Which flanks a `*` run has, given the code points before and after it (undefined = line edge). */
export function cjkFlanking(
  before: number | undefined,
  after: number | undefined,
): { canOpen: boolean; canClose: boolean } {
  const sB = isSpace(before);
  const sA = isSpace(after);
  const pB = isPunct(before);
  const pA = isPunct(after);
  return {
    canOpen: !sA && (!pA || sB || pB || cjk(before)),
    canClose: !sB && (!pB || sA || pA || cjk(after)),
  };
}

export const CjkEmphasis: MarkdownConfig = {
  parseInline: [
    {
      name: "CjkEmphasis",
      before: "Emphasis",
      parse(cx: InlineContext, next: number, start: number) {
        if (next !== STAR) return -1;
        let end = start + 1;
        while (cx.char(end) === STAR) end++;
        const before = lastCodePoint(cx.slice(Math.max(cx.offset, start - 2), start));
        const afterText = cx.slice(end, end + 2);
        const after = afterText === "" ? undefined : afterText.codePointAt(0);
        if (!cjk(before) && !cjk(after)) return -1; // not next to CJK text: the stock rule decides
        const { canOpen, canClose } = cjkFlanking(before, after);
        return cx.addDelimiter(InlineContext.emphasisAsterisk, start, end, canOpen, canClose);
      },
    },
  ],
};
