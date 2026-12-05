// Syntax highlighting of source code as class ranges: a Lezer parser plus a tag-to-class table. DOM-free.
// The classes (hl-*) are coloured by design tokens in editor.css; nothing here touches the text.
import type { Parser } from "@lezer/common";
import { highlightTree, tagHighlighter, tags } from "@lezer/highlight";

export interface HighlightRange {
  from: number;
  to: number;
  cls: string;
}

/** Longer code is shown plain: parsing it on every keystroke would cost more than the colours are worth. */
export const MAX_HIGHLIGHT_CHARS = 300_000;

const highlighter = tagHighlighter([
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.operatorKeyword,
      tags.definitionKeyword,
      tags.moduleKeyword,
      tags.modifier,
      tags.tagName,
      tags.heading,
    ],
    class: "hl-keyword",
  },
  {
    tag: [tags.string, tags.special(tags.string), tags.regexp, tags.character, tags.attributeValue],
    class: "hl-string",
  },
  { tag: [tags.number, tags.bool, tags.null, tags.atom, tags.self, tags.unit], class: "hl-number" },
  { tag: [tags.comment, tags.docComment, tags.quote], class: "hl-comment" },
  {
    tag: [
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.definition(tags.function(tags.variableName)),
      tags.macroName,
      tags.link,
    ],
    class: "hl-func",
  },
  {
    tag: [
      tags.typeName,
      tags.className,
      tags.namespace,
      tags.propertyName,
      tags.attributeName,
      tags.labelName,
      tags.annotation,
    ],
    class: "hl-type",
  },
]);

const CACHE_MAX = 48;
const cache = new Map<string, HighlightRange[]>();

/** Highlight classes for `code` (language key `lang`), in position order, non-overlapping. Cached by content. */
export function highlightCode(parser: Parser, lang: string, code: string): HighlightRange[] {
  if (code.length === 0 || code.length > MAX_HIGHLIGHT_CHARS) return [];
  const key = `${lang}\u0000${code}`;
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit); // most recently used last
    return hit;
  }
  const out: HighlightRange[] = [];
  try {
    highlightTree(parser.parse(code), highlighter, (from, to, cls) => {
      if (to > from) out.push({ from, to, cls });
    });
  } catch {
    out.length = 0; // a parser failure never breaks editing: the code stays plain
  }
  cache.set(key, out);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
  return out;
}

/** A piece of the document that holds code: [from, to) in document positions. */
export interface CodeSegment {
  from: number;
  to: number;
}

/**
 * Highlight ranges of code that is spread over several document segments (the lines of a fence inside a quote,
 * with the quote markers between them). The segments are joined by line breaks for the parser and the ranges are
 * mapped back, split at segment borders.
 */
export function mapRanges(
  segments: readonly CodeSegment[],
  ranges: readonly HighlightRange[],
): HighlightRange[] {
  const out: HighlightRange[] = [];
  let at = 0; // start of the segment in the joined text
  let r = 0;
  for (const seg of segments) {
    const len = seg.to - seg.from;
    while (r < ranges.length && ranges[r]!.to <= at) r++;
    for (let i = r; i < ranges.length && ranges[i]!.from < at + len; i++) {
      const x = ranges[i]!;
      const from = Math.max(x.from, at);
      const to = Math.min(x.to, at + len);
      if (to > from) out.push({ from: seg.from + from - at, to: seg.from + to - at, cls: x.cls });
    }
    at += len + 1;
  }
  return out;
}
