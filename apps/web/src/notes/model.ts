// Pure, DOM-free model of the note list: index entries, views, sort and search.
// Built from stored notes; the UI and the store only call these functions.
import {
  dayOfTime,
  extractSearchDates,
  foldSearch,
  isPastDue,
  liveDateFacts,
  type DayContext,
  extractSearchFields,
  labelCandidates,
  noteLocalLabels,
  findLinks,
  matchesSearchFilters,
  noteColor,
  noteTopics,
  parseSearchQuery,
  topicKey,
  noteShape,
  splitNoteSource,
  UNTITLED,
  ulidTime,
  type NoteColor,
  type NoteEmbed,
  type SearchDateFact,
  type NoteLink,
  type NoteShape,
  type NoteSort,
  type NoteSummary,
} from "@postapad/core";
import { markdownBodyOf } from "../editor/code-mode";

export type NoteView = "notes" | "archive" | "trash";

/**
 * What the sidebar needs to know about one note. Built from the storage summary (no text), so the list shows
 * at once; `haystack` is filled when the text has been indexed. Never holds the full text twice.
 */
export interface NoteEntry {
  id: string;
  rev: string;
  title: string;
  /** No title in the frontmatter and nothing to derive one from: the UI shows a localized placeholder. */
  untitled: boolean;
  /** Sort key of `title` (NFC, case folded). */
  titleKey: string;
  /**
   * NFC + case-folded title and body (frontmatter excluded), joined by a newline. `null` until the text was
   * indexed: such an entry matches a search on its title only.
   */
  haystack: string | null;
  created: number;
  modified: number;
  trashedAt: number | null;
  /** The folder the note is in (`""` = none). */
  group: string;
  pinned: boolean;
  /** Colour and shape to show (unknown or missing names are the defaults, FORMAT.md section 3.6). */
  color: NoteColor;
  shape: NoteShape;
  archived: boolean;
  /** The note is the overview page of its group (frontmatter `overview: true`). */
  overview: boolean;
  /** `topicKey` of each topic (for the `topic:` operator). */
  topics: readonly string[];
  /** The topics as written in the note (trimmed, first spelling of each), parallel to `topics`. */
  topicLabels: readonly string[];
  /**
   * Bracket names in the body that could be labels (NFC, not folded) and whether it links an attachment; `null`
   * until indexed. Whether a name is a label depends on the defined set: use `definedLabelsOf`.
   */
  labelCandidates: readonly string[] | null;
  /** The note's own local labels (frontmatter `labels`, FORMAT.md 6.2), NFC; labels in this note only. */
  localLabels?: readonly string[];
  hasAttachment: boolean | null;
  /** Its own and its open lines' due and start dates for the `due:` / `start:` operators; `null` until indexed. */
  dates: readonly SearchDateFact[] | null;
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

/** An entry from a summary alone: title, times and flags; the text is indexed later (`withText`). */
export function entryFromSummary(sum: NoteSummary): NoteEntry {
  const known = sum.metadata;
  const title = (sum.title ?? UNTITLED).normalize("NFC");
  const titleKey = normalizeForSearch(title);
  const idTime = ((): number => {
    try {
      return ulidTime(sum.id);
    } catch {
      return sum.modifiedAt;
    }
  })();
  return {
    id: sum.id,
    rev: sum.rev,
    title,
    untitled: sum.title === null,
    titleKey,
    haystack: null,
    created: toTime(known.created, idTime),
    modified: sum.modifiedAt,
    trashedAt: sum.trashedAt,
    group: sum.group,
    pinned: known.pinned === true,
    color: noteColor(known),
    shape: noteShape(known),
    archived: known.archived === true,
    overview: known.overview === true,
    topics: noteTopics(known).map(topicKey),
    topicLabels: noteTopics(known),
    labelCandidates: null,
    localLabels: noteLocalLabels(known),
    hasAttachment: null,
    dates: null,
    readOnly: sum.readOnly !== null,
  };
}

/** `entry` with its search text built from `text` (the note text the summary was made from). */
export function withText(entry: NoteEntry, text: string): NoteEntry {
  return indexText(entry, text).entry;
}

/**
 * `withText` and the note links of the same body, so a note's text is split once for both the search text
 * and the backlink index.
 */
export function indexText(
  entry: NoteEntry,
  text: string,
): { entry: NoteEntry; links: readonly NoteLink[]; embeds: readonly NoteEmbed[] } {
  const body = splitNoteSource(text).body;
  // A code note has no labels or links (FORMAT.md section 6); its text is still searched.
  const md = markdownBodyOf(text);
  const fields = extractSearchFields(md);
  const found = findLinks(md);
  return {
    entry: {
      ...entry,
      haystack: entry.titleKey + "\n" + normalizeForSearch(body),
      labelCandidates: labelCandidates(md),
      hasAttachment: fields.hasAttachment,
      dates: extractSearchDates(text),
    },
    links: found.notes,
    embeds: found.noteEmbeds,
  };
}

/** A complete entry (summary + search text) from a stored record. */
export function buildEntry(rec: NoteSummary & { text: string }): NoteEntry {
  return withText(entryFromSummary(rec), rec.text);
}

export function inView(e: NoteEntry, view: NoteView): boolean {
  if (view === "trash") return e.trashedAt !== null;
  if (e.trashedAt !== null) return false;
  return view === "archive" ? e.archived : !e.archived;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** The folded form a label name is compared in (the same as the indexed `[name]` texts). */
export const foldLabelName = (name: string): string => foldSearch(name.trim());

/** The upcoming due of a note that still counts: its own, or that of an open line; the earliest, overdue first. */
export interface NoteDue {
  /** The time as written. */
  time: string;
  overdue: boolean;
}

/** The due shown on a note's row (null: none, or the text is not indexed yet). `names` are folded label names. */
export function noteDue(
  e: NoteEntry,
  names: ReadonlySet<string> | undefined,
  ctx: DayContext,
): NoteDue | null {
  let best: { key: string; due: NoteDue } | null = null;
  for (const f of liveDateFacts(e.dates, names, e.localLabels)) {
    if (f.kind !== "due" || f.state === "plain") continue;
    const day = dayOfTime(f.time, ctx.zone);
    if (day === null) continue;
    const overdue = (f.state === "open" || !e.archived) && isPastDue(f.time, ctx);
    // Overdue ones first (oldest), then the rest by time.
    const key = (overdue ? "0" : "1") + day + f.time;
    if (!best || key < best.key) best = { key, due: { time: f.time, overdue } };
  }
  return best?.due ?? null;
}

/** How many due dates have passed on open items (and on the own due of notes that are not archived), trash left out. */
export function countOverdue(
  entries: Iterable<NoteEntry>,
  names: ReadonlySet<string> | undefined,
  ctx: DayContext,
): number {
  let n = 0;
  for (const e of entries) {
    if (e.trashedAt !== null || e.dates === null) continue;
    for (const f of liveDateFacts(e.dates, names, e.localLabels))
      if (
        f.kind === "due" &&
        (f.state === "open" || (f.state === "note" && !e.archived)) &&
        isPastDue(f.time, ctx)
      )
        n++;
  }
  return n;
}

/** Sort key of the "by due date" order: notes with a due first (earliest), the rest after. */
function dueKey(e: NoteEntry, names: ReadonlySet<string> | undefined): string | null {
  let best: string | null = null;
  for (const f of liveDateFacts(e.dates, names, e.localLabels)) {
    if (f.kind !== "due" || f.state === "plain") continue;
    const day = dayOfTime(f.time, undefined);
    if (day === null) continue;
    const key = day + f.time;
    if (best === null || key < best) best = key;
  }
  return best;
}

function compare(
  a: NoteEntry,
  b: NoteEntry,
  sort: NoteSort,
  names: ReadonlySet<string> | undefined,
  reverse = false,
): number {
  const sign = reverse ? -1 : 1;
  let d = 0;
  if (sort === "due") {
    const ka = dueKey(a, names);
    const kb = dueKey(b, names);
    if (ka !== kb) {
      if (ka === null) return 1;
      if (kb === null) return -1;
      return (ka < kb ? -1 : 1) * sign;
    }
    d = b.modified - a.modified;
  } else if (sort === "title") d = collator.compare(a.titleKey, b.titleKey) * sign;
  else if (sort === "created") d = (b.created - a.created) * sign;
  else d = (b.modified - a.modified) * sign;
  if (d !== 0) return d;
  // Stable, total order: newest first, then by id.
  d = b.modified - a.modified;
  return d !== 0 ? d : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Pinned notes first (not in the trash view), then by `sort` (`reverse` flips its natural direction). Returns a new array. */
export function sortEntries(
  entries: readonly NoteEntry[],
  sort: NoteSort,
  names?: ReadonlySet<string>,
  reverse = false,
): NoteEntry[] {
  return [...entries].sort((a, b) => {
    if (a.pinned !== b.pinned && a.trashedAt === null && b.trashedAt === null)
      return a.pinned ? -1 : 1;
    return compare(a, b, sort, names, reverse);
  });
}

/** Lower-cased NFC whitespace-separated terms; empty query -> no terms. */
export function parseQuery(query: string): string[] {
  return normalizeForSearch(query).split(/\s+/u).filter(Boolean);
}

/** Every term must occur in the title or the body (the title only while the text is not indexed). */
export function matchesTerms(e: NoteEntry, terms: readonly string[]): boolean {
  const hay = e.haystack ?? e.titleKey;
  return terms.every((t) => hay.includes(t));
}

function titleHits(e: NoteEntry, terms: readonly string[]): boolean {
  return terms.every((t) => e.titleKey.includes(t));
}

/** Entries of a view, filtered by the query (title matches first when searching) and sorted. */
export function selectNotes(
  entries: Iterable<NoteEntry>,
  view: NoteView,
  sort: NoteSort,
  query: string,
  pinnedOnly = false,
  labelNames?: ReadonlySet<string>,
  reverse = false,
): NoteEntry[] {
  const { terms, filters } = parseSearchQuery(query);
  // `is:archived` looks into the archive even from the notes view.
  const wantsArchived = filters.some(
    (f) => f.kind === "is" && f.value === "archived" && !f.negated,
  );
  const effView: NoteView = view === "notes" && wantsArchived ? "archive" : view;
  const out: NoteEntry[] = [];
  for (const e of entries)
    if (
      inView(e, effView) &&
      (!pinnedOnly || e.pinned) &&
      matchesTerms(e, terms) &&
      (filters.length === 0 || matchesSearchFilters(filters, e, undefined, labelNames))
    )
      out.push(e);
  const sorted = sortEntries(out, sort, labelNames, reverse);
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
