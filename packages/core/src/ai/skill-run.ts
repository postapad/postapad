// What the built-in skills ask for and how their answers become suggestions: pure functions (no DOM, no I/O).
// Each skill's editable prompt says what to do; the answer format is fixed here and appended to the system prompt, so
// editing a prompt cannot break the parsing. A parser either returns a complete suggestion draft, null (nothing to
// suggest) or throws; a throw fails the job as "bad-response". A partial edit is never produced: an answer that was
// cut off, empty, malformed or that names things that do not exist is refused as a whole.
import { fillTemplate } from "./skill-file";
import { noteBody, textEditDraft, type AiSuggestionDraft } from "./suggestion";
import type { AiChatResult } from "./types";

export class SkillAnswerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillAnswerError";
  }
}

function fail(why: string): never {
  throw new SkillAnswerError(why);
}

/** The system prompt: the skill's prompt with `{language}` filled, then the fixed answer format. */
export function skillSystem(prompt: string, language: string, format: string): string {
  return `${fillTemplate(prompt, { language }).trim()}\n\n${format}`;
}

export const ORGANIZE_FORMAT = [
  "Answer with one JSON object and nothing else:",
  '{"add": ["label", ...], "remove": ["label", ...], "group": "existing group path" or null, "reason": "one short sentence"}',
  "`add`: labels (names without brackets) to add to the note. `remove`: labels now on the note that do not fit.",
  '`group`: a group from the given list to move the note to, or null to leave it. Use {"add": [], "remove": [], "group": null, "reason": ""} when the note is fine.',
].join("\n");

export const RESTYLE_FORMAT =
  "Return only the rewritten Markdown of the given text. No commentary, no surrounding code fence.";

export const FIND_LINKS_FORMAT = [
  "Answer with one JSON object and nothing else:",
  '{"links": [{"to": "note id", "anchor": "exact words of the current note to link, or empty", "reason": "one short sentence"}]}',
  '`to` is a note id exactly as given. Use {"links": []} when no note fits.',
].join("\n");

export const BEAMER_FORMAT =
  "Return only the Markdown of the new note, with no commentary and no surrounding code fence.";

// Shorter versions of the formats above for small local models: one example of the answer, fewer words.
export const ORGANIZE_FORMAT_COMPACT = [
  "Reply with JSON only, like this:",
  '{"add": ["travel"], "remove": [], "group": null, "reason": "one short sentence"}',
  "add: labels to add (no brackets). remove: labels on the note that do not fit. group: a group from the list, or null.",
  'Nothing to change: {"add": [], "remove": [], "group": null, "reason": ""}',
].join("\n");

export const RESTYLE_FORMAT_COMPACT =
  "Reply with only the rewritten Markdown. No comments, no code fence.";

export const FIND_LINKS_FORMAT_COMPACT = [
  "Reply with JSON only, like this:",
  '{"links": [{"to": "NOTE_ID", "anchor": "words from the current note", "reason": "one short sentence"}]}',
  'to: an id from the list. anchor: exact words of the note, or "". No match: {"links": []}',
].join("\n");

export const BEAMER_FORMAT_COMPACT =
  "Reply with only the Markdown of the new note. No comments, no code fence.";

/** The JSON object in a model answer (a surrounding code fence or a sentence around it is tolerated). */
export function extractJson(text: string): unknown {
  const t = text.trim();
  const fenced = /^```[a-zA-Z]*\s*\r?\n([\s\S]*?)\r?\n```$/.exec(t);
  const candidates = [fenced?.[1] ?? t];
  const a = t.indexOf("{");
  const b = t.lastIndexOf("}");
  if (a >= 0 && b > a) candidates.push(t.slice(a, b + 1));
  for (const c of candidates) {
    try {
      const v: unknown = JSON.parse(c);
      if (typeof v === "object" && v !== null && !Array.isArray(v)) return v;
    } catch {
      // try the next form
    }
  }
  return fail("The answer is not a JSON object.");
}

function requireComplete(r: AiChatResult): string {
  if (r.stop === "max-tokens") fail("The answer was cut off.");
  if (r.stop === "refusal") fail("The model refused.");
  return r.text;
}

/** The text of an answer that is Markdown: not cut off, not empty; one wrapping code fence removed. */
function markdownAnswer(r: AiChatResult): string {
  let t = requireComplete(r);
  if (t.trim() === "") fail("The answer is empty.");
  const m = /^\s*```[a-zA-Z]*\r?\n([\s\S]*)\r?\n```\s*$/.exec(t);
  if (m && !/^```/m.test(m[1]!)) t = m[1]!;
  return t.replace(/\r\n?/g, "\n");
}

const eolOf = (s: string): string => /\r\n|\r|\n/.exec(s)?.[0] ?? "\n";

/** Line-view offset (every line break one position) to an offset in the stored text. */
export function lineViewToStored(text: string, pos: number): number {
  let seen = 0;
  let i = 0;
  while (i < text.length && seen < pos) {
    i += text[i] === "\r" && text[i + 1] === "\n" ? 2 : 1;
    seen++;
  }
  return i;
}

const strings = (v: unknown, what: string): string[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) return fail(`${what} is invalid.`);
  return v as string[];
};

const LABEL = /^[^\s[\]~()\\]{1,40}$/u;
const norm = (s: string): string =>
  s
    .normalize("NFC")
    .trim()
    .replace(/^\[|\]$/g, "");

export interface OrganizeContext {
  noteId: string;
  /** Labels now written in the note (as spelled there). */
  currentLabels: readonly string[];
  /** Existing group paths. */
  groups: readonly string[];
  /** The note's group (`""` = none). */
  currentGroup: string;
}

/** Labels to add/resolve and an optional group move for the open note. */
export function parseOrganize(r: AiChatResult, ctx: OrganizeContext): AiSuggestionDraft | null {
  const o = extractJson(requireComplete(r)) as Record<string, unknown>;
  const have = new Set(ctx.currentLabels.map((l) => l.toLowerCase()));
  const add: string[] = [];
  for (const raw of strings(o.add, "add")) {
    const n = norm(raw);
    if (!LABEL.test(n)) return fail("A label name is invalid.");
    if (!have.has(n.toLowerCase()) && !add.some((a) => a.toLowerCase() === n.toLowerCase()))
      add.push(n);
  }
  const remove: string[] = [];
  for (const raw of strings(o.remove, "remove")) {
    const n = norm(raw);
    const own = ctx.currentLabels.find((l) => l.toLowerCase() === n.toLowerCase());
    if (own === undefined) continue; // not on the note: nothing to resolve
    if (!remove.includes(own)) remove.push(own);
  }
  let move: string | undefined;
  const g = o.group;
  if (g !== undefined && g !== null) {
    if (typeof g !== "string") fail("The group is invalid.");
    const path = g.trim();
    const known = ctx.groups.includes(path) || path === "";
    if (!known) return fail("The group does not exist.");
    if (path !== ctx.currentGroup) move = path;
  }
  if (add.length === 0 && remove.length === 0 && move === undefined) return null;
  return {
    kind: "labels",
    noteId: ctx.noteId,
    add,
    remove,
    ...(move === undefined ? {} : { move }),
  };
}

export interface RestyleContext {
  noteText: string;
  noteId: string;
  /** The range to rewrite, as offsets into the note body. */
  from: number;
  to: number;
}

/** The selection rewritten, as a text edit on that range; null when the answer equals the original. */
export function parseRestyle(r: AiChatResult, ctx: RestyleContext): AiSuggestionDraft | null {
  const body = noteBody(ctx.noteText);
  let out = markdownAnswer(r);
  const original = body.slice(ctx.from, ctx.to);
  if (original.trim() === "") fail("There is nothing to restyle.");
  // Keep the note's own line breaks and the amount of space around the text.
  const lead = /^\s*/.exec(original)![0];
  const trail = /\s*$/.exec(original)![0];
  out = lead + out.trim() + trail;
  if (eolOf(body) !== "\n") out = out.replace(/\n/g, eolOf(body));
  if (out === original) return null;
  return textEditDraft(ctx.noteText, ctx.noteId, [{ from: ctx.from, to: ctx.to, insert: out }]);
}

export interface FindLinksContext {
  noteId: string;
  /** Ids a link may point to (the notes that were offered, or all live notes when the vault was explored). */
  allowed: ReadonlySet<string>;
  /** Ids the note links to already (upper case). */
  linked: ReadonlySet<string>;
  /** The current body, to check anchors. */
  body: string;
}

const CITE = /\s*\[cite:[^\]]*\]/g;

/** Link cards from the current note to other notes. */
export function parseFindLinks(r: AiChatResult, ctx: FindLinksContext): AiSuggestionDraft | null {
  const o = extractJson(requireComplete(r)) as Record<string, unknown>;
  if (!Array.isArray(o.links)) return fail("`links` is missing.");
  const verified = r.verifiedNotes ? new Set(r.verifiedNotes.map((i) => i.toUpperCase())) : null;
  const links: { fromNoteId: string; toNoteId: string; anchor: string; reason: string }[] = [];
  const seen = new Set<string>();
  for (const item of o.links as unknown[]) {
    if (typeof item !== "object" || item === null) return fail("A link is invalid.");
    const l = item as Record<string, unknown>;
    if (typeof l.to !== "string") return fail("A link has no target.");
    const to = l.to.trim().toUpperCase();
    if (!ctx.allowed.has(to)) return fail("A link points at an unknown note.");
    if (to === ctx.noteId.toUpperCase() || ctx.linked.has(to) || seen.has(to)) continue;
    if (verified && !verified.has(to)) continue; // explored runs: only notes that were read and cited
    const anchor = typeof l.anchor === "string" ? l.anchor.trim() : "";
    const reason = typeof l.reason === "string" ? l.reason.replace(CITE, "").trim() : "";
    seen.add(to);
    links.push({
      fromNoteId: ctx.noteId,
      toNoteId: to,
      anchor: anchor !== "" && ctx.body.includes(anchor) ? anchor : "",
      reason,
    });
  }
  return links.length === 0 ? null : { kind: "links", links };
}

/** A new note with the note reshaped for Beamer slides; shown as a preview card, created only on accept. */
export function parseBeamer(r: AiChatResult, title: string): AiSuggestionDraft {
  const body = markdownAnswer(r).trim() + "\n";
  return { kind: "new-note", title, body };
}

/** The `[label]` names written in a body (not resolved ones, not links), first spelling of each. */
export function bodyLabels(body: string): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(/\[([^\s[\]~()\\]{1,40})\]/gu)) {
    const at = m.index;
    const end = at + m[0].length;
    if (body[at - 1] === "[" || body[end] === "]" || body[end] === "(") continue;
    if (body.slice(at - 2, at) === "~~" && body.slice(end, end + 2) === "~~") continue;
    const name = m[1]!;
    if (!out.some((o) => o.toLowerCase() === name.toLowerCase())) out.push(name);
  }
  return out;
}
