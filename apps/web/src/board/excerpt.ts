// What a sticker shows of a note: the body as a few kinds of blocks with styled text runs (headings, lists, tasks,
// quotes, code, plain lines). Pure and DOM-free; the sticker draws the runs as text nodes and never as HTML, so
// a note's markup only ever shows as text. How much of it is visible is decided by the size of the sticker.

export interface Run {
  text: string;
  bold?: true;
  italic?: true;
  strike?: true;
  code?: true;
  /** A link drawn as a chip: "url" (outside page) or "note" (a note link). The target is never kept here. */
  link?: "url" | "note";
}
export interface Block {
  kind: "heading" | "text" | "item" | "task" | "quote" | "code";
  /** Heading level 1..6, or list nesting depth. */
  level: number;
  /** Bullet or number of a list item ("•", "3."). */
  marker?: string;
  checked?: boolean;
  /** Block quote depth (0: not quoted). A quoted line keeps its own kind (heading, item...) inside the bar. */
  quote?: number;
  runs: Run[];
}

/** Display text of an id link without text of its own: the note's title, or null when it is not known. */
export type NoteTitle = (id: string) => string | null;

/** Blocks kept per note and characters per block: a sticker never shows more than a screenful anyway. */
export const MAX_BLOCKS = 60;
export const BLOCK_MAX = 240;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
const FENCE = /^\s*(```|~~~)/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/** Blocks of `body`, skipping a first heading that only repeats the title. */
export function previewBlocks(body: string, title: string, noteTitle?: NoteTitle): Block[] {
  const out: Block[] = [];
  let fence = false;
  let first = true;
  for (const raw of body.split(/\r\n|\n|\r/)) {
    if (out.length >= MAX_BLOCKS) break;
    const line = raw.replace(CONTROL, " ");
    if (FENCE.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence) {
      if (line.trim() !== "")
        out.push({ kind: "code", level: 0, runs: [{ text: cut(line.trimEnd()) }] });
      continue;
    }
    if (line.trim() === "" || RULE.test(line) || TABLE_RULE.test(line)) continue;
    const block = lineBlock(line, noteTitle);
    if (first) {
      first = false;
      if (block.kind === "heading" && plain(block).normalize("NFC") === title) continue;
    }
    out.push(block);
  }
  return out;
}

const plain = (b: Block): string =>
  b.runs
    .map((r) => r.text)
    .join("")
    .trim();

function lineBlock(line: string, noteTitle?: NoteTitle): Block {
  // Block quotes first: each `>` is one level; what follows is classified as any other line.
  let quote = 0;
  let rest = line;
  for (let q = /^\s{0,3}>\s?(.*)$/.exec(rest); q; q = /^\s{0,3}>\s?(.*)$/.exec(rest)) {
    quote++;
    rest = q[1]!;
  }
  const inner = classify(rest, noteTitle);
  if (quote === 0) return inner;
  return { ...inner, kind: inner.kind === "text" ? "quote" : inner.kind, quote };
}

function classify(line: string, noteTitle?: NoteTitle): Block {
  const inline = (s: string): Run[] => inlineRuns(s, noteTitle);
  let m = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+\s*)?$/.exec(line);
  if (m) return { kind: "heading", level: m[1]!.length, runs: inline(m[2]!) };
  m = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(line);
  if (m)
    return {
      kind: "task",
      level: depth(m[1]!),
      checked: m[2] !== " ",
      runs: inline(m[3]!),
    };
  m = /^(\s*)[-*+]\s+(.*)$/.exec(line);
  if (m) return { kind: "item", level: depth(m[1]!), marker: "•", runs: inline(m[2]!) };
  m = /^(\s*)(\d{1,9})[.)]\s+(.*)$/.exec(line);
  if (m) return { kind: "item", level: depth(m[1]!), marker: `${m[2]}.`, runs: inline(m[3]!) };
  return { kind: "text", level: 0, runs: inline(line.trim()) };
}

const depth = (indent: string): number =>
  Math.min(Math.floor(indent.replace(/\t/g, "    ").length / 2), 4);

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  const c = text.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--; // never split a surrogate pair
  return text.slice(0, end) + "…";
}
const cut = (text: string): string => clip(text, BLOCK_MAX);

type Style = Pick<Run, "bold" | "italic" | "strike" | "link">;
// Order matters: the first alternative that matches at the earliest position wins. Groups:
// 1 escaped character, 2 code span fence, 3 code text, 4 note link inside, 5 image alt, 6 link text,
// 7 autolink, 8 bare URL, 9 bold (**), 10 bold (__), 11 strike, 12 italic (*), 13 italic (_).
const TOKEN = new RegExp(
  [
    String.raw`\\([!-/:-@\[-` + "`" + String.raw`{-~])`,
    String.raw`(` + "`+)(?!`)([\\s\\S]*?[^`])\\2(?!`)",
    String.raw`\[\[([^\[\]]+?)\]\]`,
    String.raw`!\[([^\]]*)\]\([^)]*\)`,
    String.raw`\[([^\]]*)\]\([^)]*\)`,
    String.raw`<((?:https?://|mailto:)[^>\s]+)>`,
    String.raw`(?<![\p{L}\p{N}])(https?://[^\s<>]*[^\s<>.,;:!?'")\]])`,
    String.raw`\*\*(?=\S)(.+?)(?<=\S)\*\*(?!\*)`,
    String.raw`__(?=\S)(.+?)(?<=\S)__(?![\p{L}\p{N}_])`,
    String.raw`~~(?=\S)(.+?)(?<=\S)~~`,
    String.raw`\*(?=[^*\s])(.+?)(?<=[^*\s])\*(?!\*)`,
    String.raw`(?<![\p{L}\p{N}_])_(?=[^_\s])(.+?)(?<=[^_\s])_(?![\p{L}\p{N}_])`,
  ].join("|"),
  "gu",
);

/** The text a note link shows: its own text, else the title of the note, else what it points at. */
function noteLinkText(inside: string, noteTitle?: NoteTitle): string {
  const bar = /(?<!\\)\|/.exec(inside);
  const target = (bar ? inside.slice(0, bar.index) : inside).replace(/#.*$/s, "").trim();
  const text = bar ? inside.slice(bar.index + 1).trim() : "";
  if (text !== "") return text.replace(/\\(.)/g, "$1");
  const id = /^[0-9A-HJKMNP-TV-Z]{26}$/i.test(target) ? target.toUpperCase() : null;
  return (id ? noteTitle?.(id) : null) ?? target.replace(/\\(.)/g, "$1");
}

/** Styled runs of one line. Emphasis markers and link targets are not shown; everything else is kept as typed. */
export function inlineRuns(text: string, noteTitle?: NoteTitle): Run[] {
  const runs: Run[] = [];
  const walk = (s: string, style: Style): void => {
    const re = new RegExp(TOKEN.source, "gu");
    let at = 0;
    for (let m = re.exec(s); m; m = re.exec(s)) {
      if (m.index > at) runs.push({ text: s.slice(at, m.index), ...style });
      at = re.lastIndex;
      if (m[1] !== undefined) runs.push({ text: m[1], ...style });
      else if (m[3] !== undefined) runs.push({ text: m[3].trim() || m[3], ...style, code: true });
      else if (m[4] !== undefined)
        runs.push({ text: noteLinkText(m[4], noteTitle), ...style, link: "note" });
      else if (m[5] !== undefined) runs.push({ text: m[5], ...style });
      else if (m[6] !== undefined) {
        if (m[6] === "") continue;
        walk(m[6], { ...style, link: "url" });
      } else if (m[7] !== undefined) runs.push({ text: m[7], ...style, link: "url" });
      else if (m[8] !== undefined) runs.push({ text: m[8], ...style, link: "url" });
      else if (m[9] !== undefined || m[10] !== undefined)
        walk(m[9] ?? m[10]!, { ...style, bold: true });
      else if (m[11] !== undefined) walk(m[11], { ...style, strike: true });
      else if (m[12] !== undefined || m[13] !== undefined)
        walk(m[12] ?? m[13]!, { ...style, italic: true });
    }
    if (at < s.length) runs.push({ text: s.slice(at), ...style });
  };
  walk(text, {});
  return trim(runs);
}
export const inline = (text: string): Run[] => inlineRuns(text);

/** Merges neighbouring runs of one style, drops empty ones and cuts the line to `BLOCK_MAX` characters. */
function trim(runs: Run[]): Run[] {
  const out: Run[] = [];
  let left = BLOCK_MAX;
  for (const r of runs) {
    if (r.text === "" || left <= 0) continue;
    const text = clip(r.text, left);
    left -= r.text.length;
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.bold === r.bold &&
      prev.italic === r.italic &&
      prev.strike === r.strike &&
      prev.code === r.code &&
      prev.link === r.link
    )
      prev.text += text;
    else out.push({ ...r, text });
  }
  return out;
}
