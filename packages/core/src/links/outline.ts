// The outline (table of contents) of a note: its top-level headings with the anchor an anchor link carries.
// One heading rule with `noteSection` (embeds) and anchor links: `topLevelBlocks` + `headingTitleText`.
// Pure TypeScript: no DOM, Node or Electron APIs.

import { scanBody } from "../content/scan";
import { splitNoteSource } from "../format/parse";
import { headingTitleText, topLevelBlocks } from "./blocks";

/** One heading of a note. */
export interface OutlineItem {
  /** 1 to 6. */
  readonly level: number;
  /** The heading as shown: inline markup removed. Never empty. */
  readonly text: string;
  /** What `[[ID#anchor]]` must carry to find this heading (the same as `text`). */
  readonly anchor: string;
  /** Index (0-based) of the heading's first line in the text. */
  readonly line: number;
  /** Offset of the heading's first character in the text. */
  readonly from: number;
  /** Offset after the heading's last character (the underline of a setext heading) in the text. */
  readonly to: number;
}

/**
 * The top-level headings of a note's text (frontmatter excluded; headings in code fences, block quotes and list
 * items are not listed), in order. A heading with no text is left out: it cannot be linked. Offsets are into `text`.
 */
export function noteOutline(text: string): OutlineItem[] {
  if (!text.includes("#") && !/^ {0,3}(?:=+|-+)[ \t]*$/m.test(text)) return [];
  const body = splitNoteSource(text).body;
  const base = text.length - body.length;
  const lines = scanBody(body);
  const out: OutlineItem[] = [];
  for (const h of topLevelBlocks(lines).headings) {
    const label = headingTitleText(lines, h);
    if (label === "") continue;
    const first = lines[h.line]!;
    const last = lines[h.last]!;
    out.push({
      level: h.level,
      text: label,
      anchor: label,
      line: h.line + lineCount(text.slice(0, base)),
      from: base + first.start,
      to: base + last.start + last.text.length,
    });
  }
  return out;
}

/** Number of line breaks in `s` (CRLF counts once). */
function lineCount(s: string): number {
  const m = s.match(/\r\n|\r|\n/g);
  return m ? m.length : 0;
}
