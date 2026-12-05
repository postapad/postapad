// Pure, DOM-free model of the note list: index entries, views, sort and search.
// Built from stored notes; the UI and the store only call these functions.
import {
  deriveTitle,
  displayTitle,
  parseNote,
  UNTITLED,
  ulidTime,
  type NoteRecord,
  type NoteSummary,
} from "@postapad/core";
import type { NoteSort } from "../settings/schema";

export type NoteView = "notes" | "archive" | "trash";

/** What the sidebar needs to know about one note. Never holds the full text twice (see `haystack`). */
export interface NoteEntry {
  id: string;
  rev: string;
  title: string;
  /** No title in the frontmatter and nothing to derive one from: the UI shows a localized placeholder. */
  untitled: boolean;
  /** Sort key of `title` (NFC, case folded). */
  titleKey: string;
  /** NFC + case-folded title and body (frontmatter excluded), joined by a newline. */
  haystack: string;
  /** Length of the title part of `haystack`. */
  titleLength: number;
  created: number;
  modified: number;
  trashedAt: number | null;
  pinned: boolean;
  archived: boolean;
  /** The note may not be rewritten (cannot be pinned/archived). */
  readOnly: boolean;
}

/** Search normalization: NFC (so decomposed Hangul jamo match composed syllables) and case folding. */
export function normalizeForSearch(s: string): string {
  return s.normalize("NFC").toLowerCase();
}

export function toTime(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : fallback;
}

export function buildEntry(rec: NoteRecord | (NoteSummary & { text: string })): NoteEntry {
  const parsed = parseNote(rec.text);
  const known = rec.metadata;
  const title = displayTitle(parsed).normalize("NFC");
  const body = parsed.source.body;
  const hasTitle = known.title !== undefined && known.title.trim() !== "";
  const code = known.code !== undefined && known.code !== false;
  const untitled = !hasTitle && deriveTitle(body, { code }) === UNTITLED;
  const titleKey = normalizeForSearch(title);
  const idTime = ((): number => {
    try {
      return ulidTime(rec.id);
    } catch {
      return rec.modifiedAt;
    }
  })();
  return {
    id: rec.id,
    rev: rec.rev,
    title,
    untitled,
    titleKey,
    haystack: titleKey + "\n" + normalizeForSearch(body),
    titleLength: titleKey.length,
    created: toTime(known.created, idTime),
    modified: rec.modifiedAt,
    trashedAt: rec.trashedAt,
    pinned: known.pinned === true,
    archived: known.archived === true,
    readOnly: rec.readOnly !== null,
  };
}

export function inView(e: NoteEntry, view: NoteView): boolean {
  if (view === "trash") return e.trashedAt !== null;
  if (e.trashedAt !== null) return false;
  return view === "archive" ? e.archived : !e.archived;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function compare(a: NoteEntry, b: NoteEntry, sort: NoteSort): number {
  let d = 0;
  if (sort === "title") d = collator.compare(a.titleKey, b.titleKey);
  else if (sort === "created") d = b.created - a.created;
  else d = b.modified - a.modified;
  if (d !== 0) return d;
  // Stable, total order: newest first, then by id.
  d = b.modified - a.modified;
  return d !== 0 ? d : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Pinned notes first (not in the trash view), then by `sort`. Returns a new array. */
export function sortEntries(entries: readonly NoteEntry[], sort: NoteSort): NoteEntry[] {
  return [...entries].sort((a, b) => {
    if (a.pinned !== b.pinned && a.trashedAt === null && b.trashedAt === null)
      return a.pinned ? -1 : 1;
    return compare(a, b, sort);
  });
}

/** Lower-cased NFC whitespace-separated terms; empty query -> no terms. */
export function parseQuery(query: string): string[] {
  return normalizeForSearch(query).split(/\s+/u).filter(Boolean);
}

/** Every term must occur in the title or the body. */
export function matchesTerms(e: NoteEntry, terms: readonly string[]): boolean {
  return terms.every((t) => e.haystack.includes(t));
}

function titleHits(e: NoteEntry, terms: readonly string[]): boolean {
  const head = e.haystack.slice(0, e.titleLength);
  return terms.every((t) => head.includes(t));
}

/** Entries of a view, filtered by the query (title matches first when searching) and sorted. */
export function selectNotes(
  entries: Iterable<NoteEntry>,
  view: NoteView,
  sort: NoteSort,
  query: string,
): NoteEntry[] {
  const terms = parseQuery(query);
  const out: NoteEntry[] = [];
  for (const e of entries) if (inView(e, view) && matchesTerms(e, terms)) out.push(e);
  const sorted = sortEntries(out, sort);
  if (terms.length === 0) return sorted;
  const hits: NoteEntry[] = [];
  const rest: NoteEntry[] = [];
  for (const e of sorted) (titleHits(e, terms) ? hits : rest).push(e);
  return [...hits, ...rest];
}

export interface ViewCounts {
  notes: number;
  archive: number;
  trash: number;
}

export function countViews(entries: Iterable<NoteEntry>): ViewCounts {
  const c: ViewCounts = { notes: 0, archive: 0, trash: 0 };
  for (const e of entries) {
    if (e.trashedAt !== null) c.trash++;
    else if (e.archived) c.archive++;
    else c.notes++;
  }
  return c;
}

/** Short modified-time label: time of day for today, else the date (year only when it differs). */
export function formatModified(ms: number, now: number, locale?: string): string {
  const d = new Date(ms);
  const n = new Date(now);
  const sameDay =
    d.getFullYear() === n.getFullYear() &&
    d.getMonth() === n.getMonth() &&
    d.getDate() === n.getDate();
  if (sameDay)
    return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(d);
  const sameYear = d.getFullYear() === n.getFullYear();
  return new Intl.DateTimeFormat(
    locale,
    sameYear
      ? { month: "short", day: "numeric" }
      : { year: "numeric", month: "short", day: "numeric" },
  ).format(d);
}
