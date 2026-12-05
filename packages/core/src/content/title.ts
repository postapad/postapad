// Derived title (FORMAT.md §3.5). English fallback `Untitled` is fixed, never
// translated (exports are UI-language independent). Pure TypeScript: no DOM, Node or Electron APIs.

import { UNTITLED } from "../format/constants";
import type { ParsedNote } from "../format/parse";
import {
  autolinkAt,
  codeSpanEnds,
  noteLinkEnd,
  parseNoteLinkInside,
  type NoteLinkParts,
} from "../links/syntax";
import { scanBody, type ScannedLine } from "./scan";

export interface DeriveTitleOptions {
  /** Note in code mode: the first non-blank line, trimmed. */
  readonly code?: boolean;
}

/** What a note link shows: its text, else its target (the title, or the id). */
function linkDisplayText(p: NoteLinkParts): string {
  if (p.text !== null) return p.text;
  return p.target.kind === "id" ? p.target.id : p.target.title;
}

/**
 * Replaces each note link `[[target#anchor|text]]` (FORMAT.md §6.3) by its display text, kept in
 * `esc` so the markup rules below leave it alone. Backslash escapes, code spans and autolinks are
 * copied unchanged.
 */
function replaceNoteLinks(input: string, esc: string[]): string {
  if (!input.includes("[[")) return input;
  const codeSpanEnd = codeSpanEnds(input);
  let out = "";
  let i = 0;
  while (i < input.length) {
    const c = input[i]!;
    if (c === "\\") {
      out += input.slice(i, i + 2);
      i += 2;
    } else if (c === "`") {
      const end = codeSpanEnd(i);
      out += input.slice(i, end);
      i = end;
    } else if (c === "<") {
      const a = autolinkAt(input, i);
      const end = a ? a.end : i + 1;
      out += input.slice(i, end);
      i = end;
    } else if (c === "[" && input[i + 1] === "[") {
      const end = noteLinkEnd(input, i);
      const parts = end === -1 ? null : parseNoteLinkInside(input.slice(i + 2, end - 2));
      if (parts) {
        esc.push(linkDisplayText(parts));
        out += `${esc.length - 1}`;
        i = end;
      } else {
        out += "[";
        i++;
      }
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Removes inline Markdown markup; a note link becomes its display text; label brackets stay (they are text). */
export function stripInlineMarkup(input: string): string {
  // Protect backslash escapes from the rules below; restored at the end.
  const esc: string[] = [];
  let s = replaceNoteLinks(input, esc).replace(/\\([!-/:-@[-`{-~])/g, (_m, c: string) => {
    esc.push(c);
    return `\uE000${esc.length - 1}\uE001`;
  });
  s = s.replace(/<(https?:\/\/[^<>\s]+|[^<>\s@]+@[^<>\s]+)>/g, "$1"); // autolinks
  s = s.replace(/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/g, ""); // inline HTML
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1"); // images
  s = s.replace(/!\[([^\]]*)\]\[[^\]]*\]/g, "$1");
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1"); // inline links
  s = s.replace(/\[([^\]]*)\]\[[^\]]*\]/g, "$1"); // reference links
  s = s.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, "$2"); // code spans
  s = s.replace(/~~([^~]+)~~/g, "$1");
  s = s.replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2");
  s = s.replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?![\w*])/g, "$1$2");
  s = s.replace(/(^|[^\w_])_(?=\S)([^_]*?\S)_(?![\w_])/g, "$1$2");
  s = s.replace(/(\d+)/g, (_m, n: string) => esc[Number(n)]!);
  return s.replace(/\s+/g, " ").trim();
}

function lineTitleText(l: ScannedLine): string {
  let t = l.text.slice(l.inlineFrom);
  if (l.kind === "heading") t = t.replace(/[ \t]+#+[ \t]*$/, "").replace(/^#+[ \t]*$/, "");
  return stripInlineMarkup(t);
}

/**
 * The display title taken from a body: the first line of the first heading or
 * paragraph (also inside lists and block quotes), markup removed; code blocks,
 * thematic breaks, HTML blocks and tables are skipped. `Untitled` when none.
 */
export function deriveTitle(body: string, options: DeriveTitleOptions = {}): string {
  const lines = scanBody(body);
  if (options.code === true) {
    for (const l of lines) if (l.kind !== "blank") return l.text.trim();
    return UNTITLED;
  }
  for (const l of lines) {
    if (l.kind !== "text" && l.kind !== "heading") continue;
    const t = lineTitleText(l);
    if (t !== "") return t;
  }
  return UNTITLED;
}

/** The title to show: `title` from the frontmatter unless absent/blank, else derived from the body. */
export function displayTitle(note: ParsedNote): string {
  const title = note.metadata.known.title;
  if (title !== undefined && title.trim() !== "") return title;
  const code = note.metadata.known.code;
  return deriveTitle(note.source.body, { code: code !== undefined && code !== false });
}
