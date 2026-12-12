// Whether a code point is a CJK letter or CJK punctuation, for the editor's relaxed `*` emphasis rule next to
// Chinese, Japanese and Korean text (FORMAT.md §6). Pure TypeScript: no DOM, Node or Electron APIs.

const CJK_SCRIPT =
  /^[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Bopomofo}]$/u;

/** Han, Hangul, Hiragana, Katakana or Bopomofo, or CJK symbols and punctuation (U+3000-303F) or full/half-width forms (U+FF00-FFEF). */
export function isCjk(cp: number): boolean {
  if ((cp >= 0x3000 && cp <= 0x303f) || (cp >= 0xff00 && cp <= 0xffef)) return true;
  if (cp >= 0x1100 && cp <= 0x11ff) return true; // Hangul Jamo (decomposed Korean)
  return cp > 0x2e7f && CJK_SCRIPT.test(String.fromCodePoint(cp));
}
