// Non-validating markup tokenizer for ENEX, ENML and HTML fragments (docs/IMPORT-EXPORT.md 2.6).
// A hand-written state machine over the string: no DOM, no DOMParser, no innerHTML. No DTD is read
// and no entity outside the fixed table below is expanded, so expansion can never grow the input
// (no external entities, no "billion laughs"). Never throws: anything that is not a well-formed
// construct is text. Every search for a closing delimiter is memoized, so the work is linear in the
// input length even for adversarial input.
import type { MarkupToken } from "../types";

/** Element nesting kept by the tokenizer; deeper start tags (and their end tags) are dropped. */
export const MAX_MARKUP_DEPTH = 256;

/** A token with the UTF-16 range `[from, to)` of its source text. */
export type PositionedToken = MarkupToken & { readonly from: number; readonly to: number };

/** Elements that never contain anything (HTML void elements and the empty ENML ones). */
export const VOID_ELEMENTS: ReadonlySet<string> = new Set([
  "br",
  "hr",
  "img",
  "en-media",
  "en-todo",
  "meta",
  "link",
  "input",
  "col",
  "area",
  "base",
  "wbr",
  "source",
  "param",
  "track",
]);

/**
 * The only named entities expanded: the XML predefined ones and the XHTML entities ENML allows.
 * A Map, so names like `constructor` or `__proto__` never reach an object prototype.
 */
const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
  ["copy", "©"],
  ["reg", "®"],
  ["trade", "™"],
  ["hellip", "…"],
  ["mdash", "—"],
  ["ndash", "–"],
  ["lsquo", "‘"],
  ["rsquo", "’"],
  ["ldquo", "“"],
  ["rdquo", "”"],
  ["bull", "•"],
  ["middot", "·"],
  ["euro", "€"],
  ["pound", "£"],
  ["yen", "¥"],
  ["cent", "¢"],
  ["deg", "°"],
  ["times", "×"],
  ["divide", "÷"],
  ["laquo", "«"],
  ["raquo", "»"],
  ["sect", "§"],
  ["para", "¶"],
  ["plusmn", "±"],
  ["frac12", "½"],
  ["frac14", "¼"],
  ["frac34", "¾"],
  ["iexcl", "¡"],
  ["iquest", "¿"],
  ["ensp", " "],
  ["emsp", " "],
  ["thinsp", " "],
  ["larr", "←"],
  ["rarr", "→"],
  ["uarr", "↑"],
  ["darr", "↓"],
]);

/** Longest `&...;` run looked at; anything longer stays as written. */
const MAX_ENTITY_LENGTH = 32;

function entityValue(name: string): string | null {
  let cp: number;
  if (/^#[xX][0-9A-Fa-f]+$/.test(name)) cp = parseInt(name.slice(2), 16);
  else if (/^#[0-9]+$/.test(name)) cp = parseInt(name.slice(1), 10);
  else return NAMED_ENTITIES.get(name) ?? null;
  if (!Number.isFinite(cp) || cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return "�";
  }
  return String.fromCodePoint(cp);
}

/** Expands the entities of the fixed table and character references; any other `&` stays. */
export function decodeEntities(s: string): string {
  let amp = s.indexOf("&");
  if (amp === -1) return s;
  let out = "";
  let last = 0;
  while (amp !== -1) {
    const limit = Math.min(s.length, amp + MAX_ENTITY_LENGTH + 2);
    let end = amp + 1;
    while (end < limit && s[end] !== ";" && s[end] !== "&") end++;
    if (end < limit && s[end] === ";") {
      const value = entityValue(s.slice(amp + 1, end));
      if (value !== null) {
        out += s.slice(last, amp) + value;
        last = end + 1;
      }
    }
    amp = s.indexOf("&", amp + 1);
  }
  return out + s.slice(last);
}

/** ASCII lower case (names are compared without Unicode case mapping). */
export function asciiLower(s: string): string {
  return s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
}

const isSpace = (c: string | undefined): boolean =>
  c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";

/** First character of an element name: ASCII letter, `_`, `:` or any non-ASCII character. */
const isNameStart = (c: string | undefined): boolean =>
  c !== undefined && (/[A-Za-z_:]/.test(c) || c.charCodeAt(0) > 0x7f);

const isNameChar = (c: string | undefined): boolean =>
  c !== undefined && (/[A-Za-z0-9_:.-]/.test(c) || c.charCodeAt(0) > 0x7f);

/** Characters that end an attribute name. */
const endsAttrName = (c: string | undefined): boolean =>
  c === undefined ||
  isSpace(c) ||
  c === "/" ||
  c === ">" ||
  c === "=" ||
  c === "<" ||
  c === '"' ||
  c === "'";

interface Scanned {
  /** Index after the construct. */
  readonly end: number;
  /** The token, or null for a skipped construct (comment, processing instruction, declaration). */
  readonly token: MarkupToken | null;
}

/**
 * Tokenizes `text` and keeps the source range of each token. See `tokenizeMarkup` for the rules.
 */
export function tokenizePositioned(text: string): PositionedToken[] {
  const n = text.length;
  const out: PositionedToken[] = [];
  // `missing.get(p)` = a position from which `p` does not occur: later searches fail at once.
  const missing = new Map<string, number>();
  const find = (pattern: string, from: number): number => {
    const known = missing.get(pattern);
    if (known !== undefined && known <= from) return -1;
    const at = text.indexOf(pattern, from);
    if (at === -1) missing.set(pattern, Math.min(known ?? from, from));
    return at;
  };
  // Once one DOCTYPE with an internal subset ran to the end, later ones only look for `>`.
  let subsetScanFailed = false;

  const declaration = (lt: number): Scanned | null => {
    // `<!DOCTYPE ...>` may hold an internal subset `[...]` with `>` in it; nothing in it is read.
    if (!subsetScanFailed && /^<!doctype/i.test(text.slice(lt, lt + 9))) {
      let quote = "";
      let depth = 0;
      for (let j = lt + 9; j < n; j++) {
        const c = text[j];
        if (quote !== "") {
          if (c === quote) quote = "";
        } else if (c === '"' || c === "'") quote = c;
        else if (c === "[") depth++;
        else if (c === "]") depth = Math.max(0, depth - 1);
        else if (c === ">" && depth === 0) return { end: j + 1, token: null };
      }
      subsetScanFailed = true;
    }
    const gt = find(">", lt + 2);
    return gt === -1 ? null : { end: gt + 1, token: null };
  };

  const endTag = (lt: number): Scanned | null => {
    let j = lt + 2;
    if (!isNameStart(text[j])) return null;
    while (isNameChar(text[j])) j++;
    const name = asciiLower(text.slice(lt + 2, j));
    while (isSpace(text[j])) j++;
    if (text[j] !== ">") return null;
    return { end: j + 1, token: { kind: "end", name } };
  };

  const startTag = (lt: number): Scanned | null => {
    let j = lt + 1;
    while (isNameChar(text[j])) j++;
    const name = asciiLower(text.slice(lt + 1, j));
    const attrs: (readonly [string, string])[] = [];
    for (;;) {
      while (isSpace(text[j])) j++;
      const c = text[j];
      if (c === undefined || c === "<") return null;
      if (c === ">")
        return { end: j + 1, token: { kind: "start", name, attrs, selfClosing: false } };
      if (c === "/") {
        if (text[j + 1] === ">") {
          return { end: j + 2, token: { kind: "start", name, attrs, selfClosing: true } };
        }
        j++;
        continue;
      }
      const nameFrom = j;
      while (!endsAttrName(text[j])) j++;
      if (j === nameFrom) return null;
      const attrName = asciiLower(text.slice(nameFrom, j));
      while (isSpace(text[j])) j++;
      let value = "";
      if (text[j] === "=") {
        j++;
        while (isSpace(text[j])) j++;
        const q = text[j];
        if (q === '"' || q === "'") {
          const close = find(q, j + 1);
          if (close === -1) return null;
          value = decodeEntities(text.slice(j + 1, close));
          j = close + 1;
        } else {
          const valueFrom = j;
          while (j < n && !isSpace(text[j]) && text[j] !== ">" && text[j] !== "<") j++;
          value = decodeEntities(text.slice(valueFrom, j));
        }
      }
      attrs.push([attrName, value]);
    }
  };

  const markupAt = (lt: number): Scanned | null => {
    const next = text[lt + 1];
    if (next === "!") {
      if (text.startsWith("<!--", lt)) {
        const close = find("-->", lt + 4);
        return close === -1 ? null : { end: close + 3, token: null };
      }
      if (text.startsWith("<![CDATA[", lt)) {
        const close = find("]]>", lt + 9);
        if (close === -1) return null;
        return { end: close + 3, token: { kind: "cdata", text: text.slice(lt + 9, close) } };
      }
      return declaration(lt);
    }
    if (next === "?") {
      const close = find("?>", lt + 2);
      return close === -1 ? null : { end: close + 2, token: null };
    }
    if (next === "/") return endTag(lt);
    if (isNameStart(next)) return startTag(lt);
    return null;
  };

  // Names of the open elements that were emitted (at most MAX_MARKUP_DEPTH).
  const open: string[] = [];
  // Start tags dropped for depth, by name: their end tags are dropped too.
  const dropped = new Map<string, number>();

  let textFrom = 0;
  const flushText = (to: number): void => {
    if (to > textFrom) {
      out.push({
        kind: "text",
        text: decodeEntities(text.slice(textFrom, to)),
        from: textFrom,
        to,
      });
    }
  };

  let i = 0;
  while (i < n) {
    const lt = text.indexOf("<", i);
    if (lt === -1) break;
    const m = markupAt(lt);
    if (m === null) {
      i = lt + 1;
      continue;
    }
    flushText(lt);
    textFrom = m.end;
    i = m.end;
    const t = m.token;
    if (t === null) continue;
    if (t.kind === "start" && !t.selfClosing && !VOID_ELEMENTS.has(t.name)) {
      if (open.length >= MAX_MARKUP_DEPTH) {
        dropped.set(t.name, (dropped.get(t.name) ?? 0) + 1);
        continue;
      }
      open.push(t.name);
    } else if (t.kind === "end") {
      const d = dropped.get(t.name) ?? 0;
      if (d > 0) {
        dropped.set(t.name, d - 1);
        continue;
      }
      const at = open.lastIndexOf(t.name);
      if (at !== -1) open.length = at;
    }
    out.push({ ...t, from: lt, to: m.end });
  }
  flushText(n);
  return out;
}

/**
 * Non-validating tokenizer for ENEX/ENML and HTML fragments (docs/IMPORT-EXPORT.md, Reading markup): a
 * hand-written state machine over the string, never DOMParser or innerHTML. Never throws; malformed
 * input becomes text tokens. Comments, processing instructions and DOCTYPE are skipped, no entity
 * other than the built-in table is expanded, nothing is fetched. Nesting deeper than 256 elements is
 * flattened: deeper start tags and their end tags are dropped, their text is kept.
 */
export function tokenizeMarkup(text: string): MarkupToken[] {
  return tokenizePositioned(text).map((t): MarkupToken => {
    switch (t.kind) {
      case "start":
        return { kind: "start", name: t.name, attrs: t.attrs, selfClosing: t.selfClosing };
      case "end":
        return { kind: "end", name: t.name };
      case "text":
        return { kind: "text", text: t.text };
      case "cdata":
        return { kind: "cdata", text: t.text };
    }
  });
}
