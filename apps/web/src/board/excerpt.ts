// What a sticker shows of a note: the body as a few kinds of blocks with styled text runs (headings, lists, tasks,
// quotes, code, plain lines). Pure and DOM-free; the sticker draws the runs as text nodes and never as HTML, so
// a note's markup only ever shows as text. How much of it is visible is decided by the size of the sticker.

export interface Run {
  text: string;
  bold?: true;
  italic?: true;
  strike?: true;
  code?: true;
}
export interface Block {
  kind: "heading" | "text" | "item" | "task" | "quote" | "code";
  /** Heading level 1..6, or list nesting depth. */
  level: number;
  /** Bullet or number of a list item ("•", "3."). */
  marker?: string;
  checked?: boolean;
  runs: Run[];
}

/** Blocks kept per note and characters per block: a sticker never shows more than a screenful anyway. */
export const MAX_BLOCKS = 60;
export const BLOCK_MAX = 240;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;
const FENCE = /^\s*(```|~~~)/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/** Blocks of `body`, skipping a first heading that only repeats the title. */
export function previewBlocks(body: string, title: string): Block[] {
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
    const block = lineBlock(line);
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

function lineBlock(line: string): Block {
  let m = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line);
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
  m = /^\s{0,3}>\s?(.*)$/.exec(line);
  if (m) return { kind: "quote", level: 0, runs: inline(m[1]!) };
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

type Style = Pick<Run, "bold" | "italic" | "strike">;
// Order matters: the first alternative that matches at the earliest position wins.
const TOKEN =
  /`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|~~([^~]+)~~|\*([^*\s][^*]*)\*|(?<![\p{L}\p{N}_])_([^_\s][^_]*)_(?![\p{L}\p{N}_])|!?\[([^\]]*)\]\([^)]*\)/gu;

/** Styled runs of one line. Emphasis markers and link targets are not shown; everything else is kept as typed. */
export function inline(text: string): Run[] {
  const runs: Run[] = [];
  const walk = (s: string, style: Style): void => {
    let at = 0;
    TOKEN.lastIndex = 0;
    for (let m = TOKEN.exec(s); m; m = TOKEN.exec(s)) {
      if (m.index > at) runs.push({ text: s.slice(at, m.index), ...style });
      const next = TOKEN.lastIndex;
      if (m[1] !== undefined) runs.push({ text: m[1], ...style, code: true });
      else if (m[2] !== undefined || m[3] !== undefined)
        nest(m[2] ?? m[3]!, { ...style, bold: true });
      else if (m[4] !== undefined) nest(m[4], { ...style, strike: true });
      else if (m[5] !== undefined || m[6] !== undefined)
        nest(m[5] ?? m[6]!, { ...style, italic: true });
      else runs.push({ text: m[7] ?? "", ...style });
      at = next;
      TOKEN.lastIndex = next;
    }
    if (at < s.length) runs.push({ text: s.slice(at), ...style });
  };
  // A nested pass uses its own regex state: save and restore the position of the outer scan.
  const nest = (s: string, style: Style): void => {
    const keep = TOKEN.lastIndex;
    walk(s, style);
    TOKEN.lastIndex = keep;
  };
  walk(text, {});
  return trim(runs);
}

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
      prev.code === r.code
    )
      prev.text += text;
    else out.push({ ...r, text });
  }
  return out;
}
