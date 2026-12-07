// AI suggestions: what a finished job proposes, checked and applied as pure functions (no DOM, no I/O).
//
// How a skill returns one: the caller of a job passes a parser `(result: AiChatResult) => AiSuggestionDraft | null`
// with the job; when the job finishes the job store stores `suggestionFromDraft(draft, job.id)` on `AiJob.suggestion`.
// A text change is built with `textEditDraft(noteText, noteId, edits)`, which records the note body it was made
// against (`base` = `textHash(body)`) and the text each range held (`expected`).
//
// Nothing is written until the user accepts. Accepting a `text-edit` (`acceptInBody` / `acceptInNote`) refuses with
// `stale` when the note body is not the base any more: AI output is never applied over changed text. Offsets are into
// the note body (after the BOM and frontmatter), so a metadata change (the `updated` stamp, a label rename) does not
// make a suggestion stale. `labels` and `links` cards become text edits on the note's current body at accept time
// (`labelEdits`, `linkEdits`); `new-note` creates a note; `text` is display-only.
import { formatNoteLink } from "../links/syntax";
import { splitNoteSource } from "../format/parse";
import { applyTextEdits, type ApplyEditsResult } from "./queue";
import type { AiChatResult, AiSuggestion, AiTextEdit } from "./types";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A suggestion before the job store gives it an id (what a skill's parser returns). */
export type AiSuggestionDraft = DistributiveOmit<AiSuggestion, "id" | "jobId">;

/** Turns a finished job's result into a suggestion draft, or null (nothing to suggest). May throw on bad output. */
export type AiSuggestionParser = (result: AiChatResult) => AiSuggestionDraft | null;

/** A range change before `expected` is filled in. */
export interface AiRangeChange {
  from: number;
  to: number;
  insert: string;
}

/** The suggestion with its ids; one per job. */
export const suggestionFromDraft = (draft: AiSuggestionDraft, jobId: string): AiSuggestion => ({
  ...draft,
  id: `sugg-${jobId}`,
  jobId,
});

/**
 * A short fingerprint of a text (53-bit cyrb53 over UTF-16 code units, plus the length). Used only to tell whether
 * the body changed since the job started; the per-range `expected` check backs it up.
 */
export function textHash(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const n = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return `${text.length.toString(36)}-${n.toString(36)}`;
}

/** The body of a note text: what follows the BOM and frontmatter. */
export const noteBody = (noteText: string): string => splitNoteSource(noteText).body;

/** A `text-edit` draft for changes computed on the body of `noteText` (offsets into that body). */
export function textEditDraft(
  noteText: string,
  noteId: string,
  changes: readonly AiRangeChange[],
): AiSuggestionDraft {
  const body = noteBody(noteText);
  return {
    kind: "text-edit",
    noteId,
    base: textHash(body),
    edits: changes.map((c) => ({ ...c, expected: body.slice(c.from, c.to) })),
  };
}

export type SuggestionCheck =
  { ok: true } | { ok: false; reason: "stale" | "range" | "overlap"; index: number };

/** Whether a `text-edit` can be applied to `body` as it is now (unchanged since the job started). */
export function checkTextEdit(
  body: string,
  s: Pick<Extract<AiSuggestion, { kind: "text-edit" }>, "base" | "edits">,
): SuggestionCheck {
  if (textHash(body) !== s.base) return { ok: false, reason: "stale", index: -1 };
  const r = applyTextEdits(body, s.edits);
  return r.ok ? { ok: true } : r;
}

/** Applies a `text-edit` to the note body. All or nothing; `stale` when the body is not the base any more. */
export function acceptInBody(
  body: string,
  s: Pick<Extract<AiSuggestion, { kind: "text-edit" }>, "base" | "edits">,
): ApplyEditsResult {
  if (textHash(body) !== s.base) return { ok: false, reason: "stale", index: -1 };
  return applyTextEdits(body, s.edits);
}

/**
 * A `text-edit` moved onto the body that accepting `applied` (edits made on the same base, e.g. another part of the
 * same long text) produced: its ranges shift by what changed before them, and `base` becomes `newBase` (the
 * `textHash` of that body). Null when an applied edit overlaps one of its ranges (then it really is stale).
 */
export function rebaseTextEdit<
  S extends Pick<Extract<AiSuggestion, { kind: "text-edit" }>, "base" | "edits">,
>(s: S, applied: readonly AiRangeChange[], newBase: string): S | null {
  const edits: AiTextEdit[] = [];
  for (const e of s.edits) {
    let shift = 0;
    for (const a of applied) {
      if (a.to <= e.from) shift += a.insert.length - (a.to - a.from);
      else if (a.from < e.to) return null;
    }
    edits.push({ ...e, from: e.from + shift, to: e.to + shift });
  }
  return { ...s, base: newBase, edits };
}

/** Note text with its body replaced; a closing `---` written without a line break gets one before a new body. */
export function withBody(noteText: string, body: string): string {
  const src = splitNoteSource(noteText);
  const fm = src.frontmatter;
  if (!fm) return src.bom + body;
  let close = fm.close;
  if (body !== "" && !/[\r\n]$/.test(close)) close += /\r\n|\r|\n/.exec(fm.open)?.[0] ?? "\n";
  return src.bom + fm.open + fm.yaml + close + body;
}

/** Applies body edits to a whole note text (BOM and frontmatter kept byte for byte). */
export function acceptInNote(
  noteText: string,
  s: Pick<Extract<AiSuggestion, { kind: "text-edit" }>, "base" | "edits">,
): ApplyEditsResult {
  const r = acceptInBody(noteBody(noteText), s);
  return r.ok ? { ok: true, text: withBody(noteText, r.text) } : r;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Offset of the first unresolved `[name]` label in `body` (not `~~[name]~~`, not part of a link), or -1. */
function findLabel(body: string, name: string): number {
  const re = new RegExp(`\\[${escapeRe(name)}\\]`, "g");
  for (let m = re.exec(body); m; m = re.exec(body)) {
    const at = m.index;
    const end = at + m[0].length;
    if (body[at - 1] === "[" || body[end] === "]" || body[end] === "(") continue;
    if (body.slice(at - 2, at) === "~~" && body.slice(end, end + 2) === "~~") continue;
    return at;
  }
  return -1;
}

const isUlid = (id: string): boolean => /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i.test(id);

const lineBreakOf = (body: string): string => /\r\n|\r|\n/.exec(body)?.[0] ?? "\n";

/**
 * Body edits for a `labels` card: names in `add` that the body does not have yet are appended as `[name]` on a new
 * last line; names in `remove` are resolved (`~~[name]~~`, never deleted). Computed on the current body.
 */
export function labelEdits(
  body: string,
  add: readonly string[],
  remove: readonly string[],
): AiTextEdit[] {
  const edits: AiTextEdit[] = [];
  for (const name of new Set(remove)) {
    const at = findLabel(body, name);
    if (at < 0) continue;
    const label = `[${name}]`;
    edits.push({ from: at, to: at + label.length, expected: label, insert: `~~${label}~~` });
  }
  const removed = new Set(remove);
  const missing = [...new Set(add)].filter((n) => !removed.has(n) && findLabel(body, n) < 0);
  if (missing.length > 0) {
    const line = missing.map((n) => `[${n}]`).join(" ");
    const eol = lineBreakOf(body);
    const insert = body === "" ? line : /[\r\n]$/.test(body) ? line + eol : eol + line;
    edits.push({ from: body.length, to: body.length, expected: "", insert });
  }
  return edits;
}

/** Ranges where an anchor must not be linked: note links, inline code and fenced code blocks. */
export function protectedRanges(body: string): [number, number][] {
  const out: [number, number][] = [];
  for (const m of body.matchAll(/!?\[\[[^\]\r\n]*\]\]|(`+)[^\r\n]*?\1(?!`)/g))
    out.push([m.index, m.index + m[0].length]);
  let fence: { ch: string; len: number; from: number } | null = null;
  let pos = 0;
  for (const line of body.split(/(?<=\n)/)) {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence === null) {
      if (f) fence = { ch: f[1]![0]!, len: f[1]!.length, from: pos };
    } else if (
      f?.[1]?.startsWith(fence.ch) === true &&
      f[1].length >= fence.len &&
      /^\s*$/.test(line.slice(f[0].length))
    ) {
      out.push([fence.from, pos + line.length]);
      fence = null;
    }
    pos += line.length;
  }
  if (fence) out.push([fence.from, body.length]);
  return out;
}

/**
 * Body edits for the links of a `links` card that start in this note: the first plain occurrence of `anchor` (never
 * inside a note link, inline code or a fenced block) becomes the link's text; when the anchor is not found the link
 * is appended on a new last line. A target the note already links to is skipped, so applying again changes nothing.
 * `title` gives a target's display title (null: an id-only link).
 */
export function linkEdits(
  body: string,
  links: readonly { toNoteId: string; anchor: string }[],
  title: (id: string) => string | null,
): AiTextEdit[] {
  const edits: AiTextEdit[] = [];
  const tail: string[] = [];
  const taken: [number, number][] = protectedRanges(body);
  const upper = body.toUpperCase();
  for (const l of links) {
    if (!isUlid(l.toNoteId)) continue; // a link only ever points at a note id
    if (upper.includes(`[[${l.toNoteId.toUpperCase()}`)) continue; // already linked
    const anchor = l.anchor.trim();
    let at = anchor === "" || /[\r\n[\]]/.test(anchor) ? -1 : body.indexOf(anchor);
    while (at >= 0 && taken.some(([a, b]) => at < b && at + anchor.length > a))
      at = body.indexOf(anchor, at + 1);
    if (at >= 0) {
      taken.push([at, at + anchor.length]);
      const insert = formatNoteLink(l.toNoteId, { text: anchor });
      edits.push({ from: at, to: at + anchor.length, expected: anchor, insert });
    } else tail.push(formatNoteLink(l.toNoteId, { text: title(l.toNoteId) }));
  }
  if (tail.length > 0) {
    const eol = lineBreakOf(body);
    const line = tail.join(" ");
    const insert = body === "" ? line : /[\r\n]$/.test(body) ? line + eol : eol + line;
    edits.push({ from: body.length, to: body.length, expected: "", insert });
  }
  return edits;
}
