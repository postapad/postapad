// The "Title" skill: what counts as a note without a proper title, how the model's answer becomes a title
// suggestion, and the text edit that applies a chosen title. Pure functions (no DOM, no I/O).
//
// How titles work (docs/FORMAT.md §3.5): the display title is the frontmatter `title` when it is not blank, else the
// first heading or paragraph line of the body. So a note that was never given a title still shows its first line in
// the list. "No proper title" is therefore decided from that first line (`titleState`):
//   - a frontmatter `title`, or a first body line that is a heading, is a proper title;
//   - a first line that is a short plain line (at most 40 characters, not ending like a sentence) is one too;
//   - a long sentence, a list item, a quote, a table, code or an empty note is not.
// A title is written into the body as the first heading (a heading that is already first has its text replaced),
// so the edit is an ordinary text edit: one undo step, and the list, the file name and the export follow the
// existing title rules.
import { scanBody } from "../content/scan";
import { lineTitleText } from "../content/title";
import { isCodeNote } from "../format/accessors";
import { parseNote } from "../format/parse";
import { extractJson, SkillAnswerError } from "./skill-run";
import { noteBody, textHash, type AiSuggestionDraft } from "./suggestion";
import type { AiChatResult, AiTextEdit } from "./types";

/** A first plain line up to this many characters counts as the note's title. */
export const PLAIN_TITLE_MAX_CHARS = 40;
/** A title the model proposes is dropped when it is longer than this. */
export const TITLE_MAX_CHARS = 80;
/** The automatic mode waits for this many non-space characters in the body. */
export const AUTO_TITLE_MIN_CHARS = 30;
/** How many titles a suggestion holds: the main one and two alternatives. */
export const TITLE_COUNT = 3;

export type TitleState =
  | { state: "titled"; source: "property" | "heading" | "line" }
  | { state: "untitled"; reason: "empty" | "long-line" | "item" | "other" }
  /** A code note: its first line is code, not a title. */
  | { state: "code" };

const SENTENCE_END = /[.!?。！？…]$/u;
const chars = (s: string): number => Array.from(s).length;

/** Whether the note has a proper title, and where it comes from. */
export function titleState(noteText: string): TitleState {
  const parsed = parseNote(noteText);
  if (isCodeNote(parsed.metadata.known)) return { state: "code" };
  const own = parsed.metadata.known.title;
  if (own !== undefined && own.trim() !== "") return { state: "titled", source: "property" };
  const first = scanBody(parsed.source.body).find((l) => l.kind !== "blank");
  if (!first) return { state: "untitled", reason: "empty" };
  if (first.kind === "heading") {
    return lineTitleText(first) === ""
      ? { state: "untitled", reason: "other" }
      : { state: "titled", source: "heading" };
  }
  if (first.kind !== "text") return { state: "untitled", reason: "other" };
  if (first.listItem || first.inlineFrom > 0) return { state: "untitled", reason: "item" };
  const text = lineTitleText(first);
  if (text === "") return { state: "untitled", reason: "other" };
  return chars(text) <= PLAIN_TITLE_MAX_CHARS && !SENTENCE_END.test(text)
    ? { state: "titled", source: "line" }
    : { state: "untitled", reason: "long-line" };
}

/** True when the note has no proper title (an empty note and a code note do not count as untitled here). */
export const lacksProperTitle = (noteText: string): boolean =>
  titleState(noteText).state === "untitled";

/** Non-space characters of the note body (what "has some content" counts). */
export const bodyChars = (noteText: string): number =>
  chars(noteBody(noteText).replace(/\s+/g, ""));

/** The automatic mode asks about a note that lacks a proper title and has enough content. */
export const isAutoTitleCandidate = (noteText: string): boolean =>
  lacksProperTitle(noteText) && bodyChars(noteText) >= AUTO_TITLE_MIN_CHARS;

/**
 * Whether the content changed enough since a note was last asked about (its non-space length then and now) to ask
 * again after the user dismissed or ignored the suggestion: by at least half, and at least 60 characters.
 */
export function changedALot(askedChars: number, nowChars: number): boolean {
  const d = Math.abs(nowChars - askedChars);
  return d >= 60 && d * 2 >= askedChars;
}

export const TITLE_FORMAT = [
  "Answer with one JSON object and nothing else:",
  '{"title": "the best title", "alternatives": ["another idea", "a third idea"]}',
  "Write every title in the language of the note. Each is plain text: no quotes, no Markdown, no trailing period, one short line (at most 8 words, or about 30 characters in Korean, Japanese or Chinese).",
].join("\n");

export const TITLE_FORMAT_COMPACT = [
  "Reply with JSON only, like this:",
  '{"title": "Best title", "alternatives": ["Idea two", "Idea three"]}',
  "Use the language of the note. Plain text, one short line (at most 8 words), no quotes, no period.",
].join("\n");

const QUOTES = /^["'`“”‘’「」『』《》«»]+|["'`“”‘’「」『』《》«»]+$/gu;

/** One proposed title made safe for a heading: one line, no quotes, no list marker, no trailing period; "" when unusable. */
export function cleanTitle(raw: string): string {
  let s = raw.replace(/\s+/g, " ").trim();
  s = s.replace(/^(?:[-*+•]|\d{1,2}[.)])\s+/u, "");
  s = s.replace(/^#{1,6}\s+/, "");
  s = s.replace(/^(?:title|suggested title|제목)\s*[:：]\s*/iu, "");
  s = s.replace(QUOTES, "").trim();
  s = s.replace(/[.。]+$/u, "").trim();
  if (s === "" || chars(s) > TITLE_MAX_CHARS) return "";
  return s;
}

/** The distinct, usable titles in `list` (main first), at most `TITLE_COUNT`. */
export function cleanTitles(list: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of list) {
    const t = cleanTitle(raw);
    if (t !== "" && !out.some((o) => o.toLowerCase() === t.toLowerCase())) out.push(t);
    if (out.length >= TITLE_COUNT) break;
  }
  return out;
}

/** Titles from an answer: the JSON object when there is one, else the answer's lines (a model that ignored the format). */
function answerTitles(text: string): string[] {
  try {
    const o = extractJson(text) as Record<string, unknown>;
    const main = typeof o.title === "string" ? [o.title] : [];
    const alts = Array.isArray(o.alternatives)
      ? o.alternatives.filter((x): x is string => typeof x === "string")
      : [];
    return [...main, ...alts];
  } catch {
    return text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== "" && !l.startsWith("```"));
  }
}

export interface TitleContext {
  noteId: string;
  /** The note text the job was started on (its body is what the stale check compares). */
  noteText: string;
}

/** A `title` suggestion (the main title first), or a thrown answer error. Nothing is written by it. */
export function parseTitles(r: AiChatResult, ctx: TitleContext): AiSuggestionDraft {
  if (r.stop === "max-tokens") throw new SkillAnswerError("The answer was cut off.");
  if (r.stop === "refusal") throw new SkillAnswerError("The model refused.");
  const titles = cleanTitles(answerTitles(r.text));
  if (titles.length === 0) throw new SkillAnswerError("The answer has no usable title.");
  return {
    kind: "title",
    noteId: ctx.noteId,
    base: textHash(noteBody(ctx.noteText)),
    titles,
  };
}

/** Whether a title suggestion was made on this very body (it is refused over changed text). */
export const titleBaseMatches = (noteText: string, base: string): boolean =>
  textHash(noteBody(noteText)) === base;

/**
 * The body edit that gives the note `title`: the text of a first ATX heading is replaced (its level and closing
 * marks kept), else `# title` becomes a new first line. Empty when the title is unusable.
 */
export function titleEdits(body: string, rawTitle: string): AiTextEdit[] {
  const title = cleanTitle(rawTitle);
  if (title === "") return [];
  const eol = /\r\n|\r|\n/.exec(body)?.[0] ?? "\n";
  const first = scanBody(body).find((l) => l.kind !== "blank");
  if (first?.kind === "heading") {
    const m = /^( {0,3}#{1,6})([ \t]*)(.*?)((?:[ \t]+#+)?[ \t]*)$/u.exec(first.text);
    if (m) {
      const from = first.start + m[1]!.length;
      const to = first.start + m[1]!.length + m[2]!.length + m[3]!.length;
      return [{ from, to, expected: body.slice(from, to), insert: ` ${title}` }];
    }
  }
  const insert = `# ${title}${eol}${body.trim() === "" ? "" : eol}`;
  return [{ from: 0, to: 0, expected: "", insert }];
}
