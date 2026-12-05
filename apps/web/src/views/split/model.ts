// Pure, DOM-free model of the split/merge view: one note body shown as parts, one per heading, and shown
// merged again. A view only: the parts are slices of the stored text, never written back, so the note file
// stays byte-exact (the parts joined in order are always the body).
import { splitNoteSource } from "@postapad/core";

export interface Part {
  /** Heading text without the `#` marks; `""` for the text before the first heading. */
  title: string;
  /** Heading level 1..6; 0 for the text before the first heading. */
  level: number;
  /** The slice of the body, heading line included, line endings untouched. */
  text: string;
}

export interface SplitResult {
  /** Text before the body (BOM and frontmatter); kept out of the parts. */
  head: string;
  parts: Part[];
  /** Heading level the parts were cut at. */
  level: number;
  /** Heading levels the body has (outside code fences), ascending. */
  levels: number[];
}

const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

interface Heading {
  at: number;
  level: number;
  title: string;
}

/** ATX headings of `body` outside fenced code blocks, with their offsets. */
export function findHeadings(body: string): Heading[] {
  const out: Heading[] = [];
  let fence: { ch: string; len: number } | null = null;
  let pos = 0;
  while (pos < body.length) {
    let end = body.indexOf("\n", pos);
    end = end === -1 ? body.length : end + 1;
    const line = body
      .slice(pos, end)
      .replace(/\r?\n$/, "")
      .replace(/\r$/, "");
    const f = FENCE.exec(line);
    if (fence) {
      if (f && f[1]!.startsWith(fence.ch) && f[1]!.length >= fence.len && line.trim() === f[1])
        fence = null;
    } else if (f) {
      fence = { ch: f[1]![0]!, len: f[1]!.length };
    } else {
      const h = HEADING.exec(line);
      if (h) out.push({ at: pos, level: h[1]!.length, title: (h[2] ?? "").trim() });
    }
    pos = end;
  }
  return out;
}

/**
 * Cuts the body of `text` at every heading of `level` or shallower (so a `##` part keeps its `###` children).
 * `level` 0 picks the shallowest level the note has. A note without headings is one part.
 */
export function splitByHeadings(text: string, level = 0): SplitResult {
  const src = splitNoteSource(text);
  const head = text.slice(0, text.length - src.body.length);
  const body = src.body;
  const heads = findHeadings(body);
  const levels = [...new Set(heads.map((h) => h.level))].sort((a, b) => a - b);
  const cut = level > 0 ? level : (levels[0] ?? 1);
  const marks = heads.filter((h) => h.level <= cut);
  const parts: Part[] = [];
  const first = marks[0]?.at ?? body.length;
  if (first > 0 || marks.length === 0)
    parts.push({ title: "", level: 0, text: body.slice(0, first) });
  marks.forEach((m, i) => {
    const to = marks[i + 1]?.at ?? body.length;
    parts.push({ title: m.title, level: m.level, text: body.slice(m.at, to) });
  });
  return { head, parts, level: cut, levels };
}

/** The parts joined back: equals the body they were cut from. */
export const mergeParts = (parts: readonly Part[]): string => parts.map((p) => p.text).join("");
