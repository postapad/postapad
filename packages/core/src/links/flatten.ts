// Note embeds (docs/FORMAT.md §6.6): which embeds expand, the content they show, and flattening a
// body into one text. Pure functions over note texts the caller passes in: nothing is read,
// written or fetched, so showing, printing and exporting all use the same rules.
// Pure TypeScript: no DOM, Node or Electron APIs.

import { scanBody } from "../content/scan";
import { firstLineEnding, splitLines, trimWhitespace } from "../format/lines";
import { topicKey } from "../format/parse";
import type { Ulid } from "../format/types";
import { headingTitleText, topLevelBlocks } from "./blocks";
import { findLinks } from "./find";

/** Deepest level of embeds that is expanded: an embed in the note itself has depth 1. */
export const MAX_EMBED_DEPTH = 5;
/** Most embeds expanded for one note, in text order. */
export const MAX_EXPANDED_EMBEDS = 500;

/** A note as flattening sees it. */
export interface FlattenNote {
  /** Stable key in the vault (its id, or its vault path when unadopted). */
  readonly key: string;
  /** Valid `id`, or `null`: an unadopted note cannot be embedded. */
  readonly id: Ulid | null;
  readonly trashed: boolean;
  /** The note's `code` value (FORMAT.md §3.3): `false`, `true` or a language id. */
  readonly code: boolean | string;
  /** The text after the frontmatter (§3.1). */
  readonly body: string;
}

/** The notes flattening may read. */
export interface FlattenVault {
  note(key: string): FlattenNote | undefined;
  /** Every note (also in the trash) with this id, upper case. */
  byId(id: string): readonly FlattenNote[];
}

/** Builds a vault from notes (cost proportional to their number). */
export function createFlattenVault(notes: Iterable<FlattenNote>): FlattenVault {
  const byKey = new Map<string, FlattenNote>();
  const byId = new Map<string, FlattenNote[]>();
  for (const n of notes) {
    byKey.set(n.key, n);
    if (n.id !== null) {
      const id = n.id.toUpperCase();
      const list = byId.get(id);
      if (list) list.push(n);
      else byId.set(id, [n]);
    }
  }
  return { note: (key) => byKey.get(key), byId: (id) => byId.get(id) ?? [] };
}

/** Why a block note embed is shown as a link instead of its content (FORMAT.md §6.6). */
export type EmbedSkipReason =
  "missing" | "trashed" | "ambiguous" | "no-heading" | "loop" | "too-deep" | "too-many";

/** A block note embed that was not expanded. */
export interface SkippedEmbed {
  /** Key of the note whose text holds the embed. */
  readonly note: string;
  /** Offsets of the embed in the text that was flattened: the note's body, or the section an anchored embed took. */
  readonly from: number;
  readonly to: number;
  readonly reason: EmbedSkipReason;
}

export interface FlattenResult {
  readonly text: string;
  /** Number of embeds expanded, at any depth. */
  readonly expanded: number;
  /** Block note embeds shown as links, in the order they were met (pre-order). */
  readonly skipped: readonly SkippedEmbed[];
}

/** A code note: `code` is `true` or a non-empty language id (FORMAT.md §3.3). */
const isCode = (n: FlattenNote): boolean =>
  n.code === true || (typeof n.code === "string" && n.code !== "");

const isBlank = (s: string): boolean => trimWhitespace(s) === "";

/** The longest run of backticks in `s`. */
function longestBacktickRun(s: string): number {
  let best = 0;
  let run = 0;
  for (const c of s) {
    run = c === "`" ? run + 1 : 0;
    if (run > best) best = run;
  }
  return best;
}

/** The text of the first top-level heading titled `anchor` and its section, or `null` (FORMAT.md §6.6). */
export function noteSection(body: string, anchor: string): string | null {
  const r = noteSectionRange(body, anchor);
  return r === null ? null : body.slice(r.from, r.to);
}

/**
 * Where the section of `anchor` is in `body` (UTF-16 offsets, `to` exclusive): from the start of its heading line to
 * the start of the next top-level heading of the same or a higher level, or the end. `null` when no heading matches.
 */
export function noteSectionRange(
  body: string,
  anchor: string,
): { readonly from: number; readonly to: number } | null {
  const lines = scanBody(body);
  const { headings } = topLevelBlocks(lines);
  const want = topicKey(anchor);
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i]!;
    if (topicKey(headingTitleText(lines, h)) !== want) continue;
    let end = body.length;
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j]!.level <= h.level) {
        end = lines[headings[j]!.line]!.start;
        break;
      }
    }
    return { from: lines[h.line]!.start, to: end };
  }
  return null;
}

/**
 * The content of a note for an embed, before its own embeds are expanded: its body, or its
 * section for `anchor`; `null` when `anchor` finds no heading. A code note has no sections.
 */
export function embedContent(note: FlattenNote, anchor: string | null): string | null {
  if (anchor === null) return note.body;
  if (isCode(note)) return null;
  return noteSection(note.body, anchor);
}

/** Resolves an embed's id as an id link does (FORMAT.md §6.3.4). */
function resolveTarget(
  vault: FlattenVault,
  id: string,
): { note: FlattenNote } | { reason: "missing" | "trashed" | "ambiguous" } {
  const all = vault.byId(id.toUpperCase());
  const live = all.filter((n) => !n.trashed);
  if (live.length === 1) return { note: live[0]! };
  if (live.length > 1) return { reason: "ambiguous" };
  return { reason: all.length > 0 ? "trashed" : "missing" };
}

interface Run {
  readonly vault: FlattenVault;
  readonly eol: string;
  expanded: number;
  readonly skipped: SkippedEmbed[];
}

/** A text's lines joined by `eol`, without leading and trailing blank lines. */
function trimBlankLines(text: string, eol: string): string {
  const lines = splitLines(text);
  let a = 0;
  let b = lines.length;
  while (a < b && isBlank(lines[a]!.text)) a++;
  while (b > a && isBlank(lines[b - 1]!.text)) b--;
  return lines
    .slice(a, b)
    .map((l) => l.text)
    .join(eol);
}

/** A code note as one fenced block (FORMAT.md §6.6, flattening step 3). */
function fencedCode(note: FlattenNote, eol: string): string {
  const fence = "`".repeat(Math.max(3, longestBacktickRun(note.body) + 1));
  const lang = typeof note.code === "string" ? note.code : "";
  const lines = splitLines(note.body).map((l) => l.text);
  while (lines.length > 0 && isBlank(lines[lines.length - 1]!)) lines.pop();
  return `${fence}${lang}${eol}${lines.join(eol)}${eol}${fence}`;
}

/** Flattens `text` (a body or a section of a note, held by `holder`) whose embeds have depth `depth`. */
function flatten(run: Run, holder: string, text: string, depth: number, path: string[]): string {
  if (!text.includes("![[")) return text;
  const embeds = findLinks(text).noteEmbeds.filter((e) => e.block);
  if (embeds.length === 0) return text;
  const lines = splitLines(text);
  const lineOf = (offset: number): number => {
    let lo = 0;
    let hi = lines.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lines[mid]!.start <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  let out = "";
  let copied = 0;
  // Lines that held an expanded embed (also those removed because their content was empty).
  const expandedLines = new Set<number>();
  for (const e of embeds) {
    const skip = (reason: EmbedSkipReason): void => {
      run.skipped.push({ note: holder, from: e.from, to: e.to, reason });
    };
    const target = resolveTarget(run.vault, e.id);
    if (!("note" in target)) {
      skip(target.reason);
      continue;
    }
    const note = target.note;
    const raw = embedContent(note, e.anchor);
    if (raw === null) {
      skip("no-heading");
      continue;
    }
    if (path.includes(note.key)) {
      skip("loop");
      continue;
    }
    if (depth > MAX_EMBED_DEPTH) {
      skip("too-deep");
      continue;
    }
    if (run.expanded >= MAX_EXPANDED_EMBEDS) {
      skip("too-many");
      continue;
    }
    run.expanded++;
    const n = lineOf(e.from);
    expandedLines.add(n);
    const content = !isCode(note)
      ? trimBlankLines(flatten(run, note.key, raw, depth + 1, [...path, note.key]), run.eol)
      : fencedCode(note, run.eol);
    const line = lines[n]!;
    const lineEnd = line.start + line.text.length + line.eol.length;
    const before = n > 0 ? lines[n - 1]! : null;
    const after = n + 1 < lines.length ? lines[n + 1]! : null;
    let rep = "";
    if (content !== "" || isCode(note)) {
      if (before !== null && !isBlank(before.text) && !expandedLines.has(n - 1)) rep += run.eol;
      rep += content;
      if (line.eol !== "") rep += run.eol;
      if (after !== null && !isBlank(after.text)) rep += run.eol;
    }
    out += text.slice(copied, line.start) + rep;
    copied = lineEnd;
  }
  return out + text.slice(copied);
}

/**
 * Flattens the body of the note `rootKey` (FORMAT.md §6.6): each expanded block note embed is
 * replaced by its content. Also reports the embeds that were not expanded and why. A root that is
 * unknown or a code note gives its body unchanged. Never changes a stored text.
 */
export function flattenNote(rootKey: string, vault: FlattenVault): FlattenResult {
  const root = vault.note(rootKey);
  if (root === undefined) return { text: "", expanded: 0, skipped: [] };
  if (isCode(root)) return { text: root.body, expanded: 0, skipped: [] };
  const run: Run = { vault, eol: firstLineEnding(root.body), expanded: 0, skipped: [] };
  const text = flatten(run, root.key, root.body, 1, [root.key]);
  return { text, expanded: run.expanded, skipped: run.skipped };
}

/** `flattenNote(rootKey, vault).text`. */
export function flattenBody(rootKey: string, vault: FlattenVault): string {
  return flattenNote(rootKey, vault).text;
}
