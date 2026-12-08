// Search query parser: plain terms plus operators (`label:` `topic:` `color:` `after:` `before:` `is:` `has:`).
// Pure TypeScript: no DOM, Node or Electron APIs. A query is a UI concern, not part of the file format.
import { topicKey } from "../format/parse";
import { findEmbeds } from "../links/find";
import {
  addDays,
  dayOfTime,
  daysInMonth,
  isPastDue,
  todayOf,
  type DayContext,
} from "../content/day";

export type SearchOperator =
  "label" | "topic" | "color" | "after" | "before" | "is" | "has" | "due" | "start";

export const SEARCH_OPERATORS: readonly SearchOperator[] = [
  "label",
  "topic",
  "color",
  "after",
  "before",
  "is",
  "has",
  "due",
  "start",
];

/** Values of `is:`. */
export const IS_VALUES = ["archived", "pinned"] as const;
/** Values of `has:`. */
export const HAS_VALUES = ["attachment", "due", "start"] as const;
/** Relative values of `due:` and `start:`; a date or period (`2026-12`, `2026-12-10`) with an optional `<`, `<=`, `>`, `>=` also works. */
export const DATE_WORDS = ["today", "tomorrow", "overdue", "week", "month", "none"] as const;

/** What a `due:` / `start:` filter asks: a relative word, or a comparison with a period given as inclusive days. */
export type DateTest =
  | { readonly word: (typeof DATE_WORDS)[number] }
  | {
      readonly cmp: "eq" | "lt" | "le" | "gt" | "ge";
      /** First and last day of the period, `YYYY-MM-DD`. */
      readonly from: string;
      readonly to: string;
    };

export type SearchFilter = { readonly negated: boolean } & (
  | { readonly kind: "label" | "topic" | "color"; readonly value: string }
  | { readonly kind: "after" | "before"; readonly time: number }
  | { readonly kind: "is"; readonly value: (typeof IS_VALUES)[number] }
  | { readonly kind: "has"; readonly value: (typeof HAS_VALUES)[number] }
  | { readonly kind: "due" | "start"; readonly test: DateTest }
);

export interface ParsedSearch {
  /** Plain terms, NFC + lower case; every one must occur in the title or body. */
  readonly terms: readonly string[];
  readonly filters: readonly SearchFilter[];
}

/** NFC + lower case, the form of every term and value compared by search. */
export function foldSearch(s: string): string {
  return s.normalize("NFC").toLowerCase();
}

const OPERATORS = new Set<string>(SEARCH_OPERATORS);
const SPACE = /\s/u;

/**
 * A date or date-time as an instant (epoch ms), or `null` when it is not one. Accepted: `YYYY`, `YYYY-MM`,
 * `YYYY-MM-DD`, then optionally `T` or a space and `HH:MM[:SS]`, then optionally `Z` or an offset
 * (`+09:00`, `+0900`, `+09`). Without an offset the time is local. A partial date is the start of its period.
 */
export function parseSearchDate(input: string): number | null {
  const m =
    /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}(?::?\d{2})?)?)?)?)?$/u.exec(
      input.trim(),
    );
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6]].map((x) =>
    x === undefined ? undefined : Number(x),
  ) as [number, number | undefined, number | undefined, number?, number?, number?];
  const month = mo ?? 1;
  const day = d ?? 1;
  const hour = h ?? 0;
  const min = mi ?? 0;
  const sec = s ?? 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || min > 59 || sec > 59)
    return null;
  const zone = m[7];
  let time: number;
  if (zone === undefined) {
    const local = new Date(y, month - 1, day, hour, min, sec);
    local.setFullYear(y); // years 0-99 are not 1900+
    if (local.getMonth() !== month - 1 || local.getDate() !== day) return null;
    time = local.getTime();
  } else {
    const utc = Date.UTC(y, month - 1, day, hour, min, sec);
    const check = new Date(utc);
    if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
    let offset = 0;
    if (zone !== "Z") {
      const digits = zone.slice(1).replace(":", "");
      const oh = Number(digits.slice(0, 2));
      const om = digits.length > 2 ? Number(digits.slice(2, 4)) : 0;
      if (oh > 23 || om > 59) return null;
      offset = (oh * 60 + om) * 60_000 * (zone.startsWith("-") ? -1 : 1);
    }
    time = utc - offset;
  }
  return Number.isFinite(time) ? time : null;
}

/** A period `YYYY`, `YYYY-MM` or `YYYY-MM-DD` as its first and last day, or null. */
function periodDays(value: string): { from: string; to: string } | null {
  const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/u.exec(value);
  if (!m || parseSearchDate(value) === null) return null;
  const y = m[1]!;
  if (m[3]) return { from: value, to: value };
  if (m[2]) {
    const first = `${y}-${m[2]}-01`;
    return { from: first, to: `${y}-${m[2]}-${String(daysInMonth(first)).padStart(2, "0")}` };
  }
  return { from: `${y}-01-01`, to: `${y}-12-31` };
}

function buildDateTest(raw: string): DateTest | null {
  const v = foldSearch(raw);
  if ((DATE_WORDS as readonly string[]).includes(v))
    return { word: v as (typeof DATE_WORDS)[number] };
  const m = /^(<=|>=|<|>)?(.+)$/u.exec(v);
  const p = m ? periodDays(m[2]!.trim()) : null;
  if (!m || !p) return null;
  const ops: Record<string, "lt" | "le" | "gt" | "ge"> = {
    "<": "lt",
    "<=": "le",
    ">": "gt",
    ">=": "ge",
  };
  const sign = m[1];
  return { cmp: sign === undefined ? "eq" : ops[sign]!, ...p };
}

function buildFilter(op: string, raw: string, negated: boolean): SearchFilter | null {
  const value = raw.trim();
  if (value === "") return null;
  switch (op) {
    case "label": {
      const name = value.replace(/^\[(.*)\]$/su, "$1").trim();
      return name === "" ? null : { negated, kind: "label", value: foldSearch(name) };
    }
    case "topic":
      return { negated, kind: "topic", value: topicKey(value) };
    case "color":
      return { negated, kind: "color", value: foldSearch(value) };
    case "after":
    case "before": {
      const time = parseSearchDate(value);
      return time === null ? null : { negated, kind: op, time };
    }
    case "is": {
      const v = foldSearch(value);
      return (IS_VALUES as readonly string[]).includes(v)
        ? { negated, kind: "is", value: v as (typeof IS_VALUES)[number] }
        : null;
    }
    case "has": {
      const v = foldSearch(value);
      return (HAS_VALUES as readonly string[]).includes(v)
        ? { negated, kind: "has", value: v as (typeof HAS_VALUES)[number] }
        : null;
    }
    case "due":
    case "start": {
      const test = buildDateTest(value);
      return test === null ? null : { negated, kind: op, test };
    }
    default:
      return null;
  }
}

/** Reads a value at `i`: a double-quoted string (an unclosed quote runs to the end) or up to whitespace. */
function readValue(q: string, i: number): { value: string; end: number; quoted: boolean } {
  if (q[i] === '"') {
    const close = q.indexOf('"', i + 1);
    const end = close < 0 ? q.length : close + 1;
    return { value: q.slice(i + 1, close < 0 ? q.length : close), end, quoted: true };
  }
  let end = i;
  while (end < q.length && !SPACE.test(q[end]!)) end++;
  return { value: q.slice(i, end), end, quoted: false };
}

/**
 * Splits a query into plain terms and operator filters. `-op:value` negates a filter. Values may be quoted
 * (`topic:"my topic"`). Anything that is not a known operator with a valid value (`foo:bar`, `after:soon`,
 * `label:`) stays a plain term, so a search never silently drops what was typed. A quoted phrase is one term.
 */
export function parseSearchQuery(query: string): ParsedSearch {
  const terms: string[] = [];
  const filters: SearchFilter[] = [];
  let i = 0;
  while (i < query.length) {
    if (SPACE.test(query[i]!)) {
      i++;
      continue;
    }
    const start = i;
    const head = /^(-?)([A-Za-z]+):/u.exec(query.slice(i, i + 40));
    if (head && OPERATORS.has(head[2]!.toLowerCase())) {
      const v = readValue(query, i + head[0].length);
      const f = buildFilter(head[2]!.toLowerCase(), v.value, head[1] === "-");
      i = v.end;
      if (f) filters.push(f);
      else terms.push(foldSearch(query.slice(start, i)));
      continue;
    }
    const v = readValue(query, i);
    i = v.end;
    const text = v.value.trim();
    if (text !== "") terms.push(foldSearch(text));
  }
  return { terms, filters };
}

/** What a filter looks at. `null` fields are not known yet (the note text is not indexed). */
export interface SearchDoc {
  /** Names written as `[name]` in the body that could be labels (`labelCandidates`, NFC); `label:` only counts the defined ones. */
  readonly labelCandidates: readonly string[] | null;
  /** The note's own local labels (frontmatter `labels`, FORMAT.md 6.2): labels in this note too. */
  readonly localLabels?: readonly string[];
  /** `topicKey` of every topic (the form `topic:` values are kept in). */
  readonly topics: readonly string[];
  readonly color: string;
  /** Last modified, epoch ms. */
  readonly modified: number;
  readonly archived: boolean;
  readonly pinned: boolean;
  readonly hasAttachment: boolean | null;
  /** The dated facts of the note (`extractSearchDates`); null or absent until the text is indexed. */
  readonly dates?: readonly SearchDateFact[] | null;
}

/**
 * A due or start of a note, ready for matching (FORMAT.md 6.7): the note's own (`note`), a dated line that is
 * not done (`open`: a task or labelled line still open) or a plain dated line or heading (`plain`, no status).
 * Done lines are left out.
 */
export interface SearchDateFact {
  readonly kind: "due" | "start";
  /** The date or date-time as written. */
  readonly time: string;
  readonly state: "note" | "open" | "plain";
  /**
   * For a plain line that has `[name]` text: the folded names and whether each is resolved. Which of them are
   * labels is decided when the filter runs (with the vault's current label set), so the index never depends on
   * when the label definitions were loaded.
   */
  readonly brackets?: readonly { readonly name: string; readonly resolved: boolean }[];
}

/**
 * The facts that still count: a bracketed line is open or done by the label set; done lines drop out. `local` are
 * the note's own local labels (frontmatter `labels`, FORMAT.md 6.2), which count in this note like `names`.
 */
export function liveDateFacts(
  dates: readonly SearchDateFact[] | null | undefined,
  vaultNames: ReadonlySet<string> | undefined,
  local?: readonly string[],
): readonly SearchDateFact[] {
  const all = dates ?? [];
  if (!vaultNames) return all;
  const names =
    local && local.length > 0 ? new Set([...vaultNames, ...local.map(foldSearch)]) : vaultNames;
  const out: SearchDateFact[] = [];
  for (const f of all) {
    if (f.state !== "plain" || !f.brackets) {
      out.push(f);
      continue;
    }
    const mine = f.brackets.filter((b) => names.has(b.name));
    if (mine.length === 0) out.push(f);
    else if (mine.some((b) => !b.resolved)) out.push({ ...f, state: "open" });
  }
  return out;
}

function matchesDate(
  kind: "due" | "start",
  test: DateTest,
  d: SearchDoc,
  ctx: DayContext,
  names: ReadonlySet<string> | undefined,
): boolean {
  const facts = liveDateFacts(d.dates, names, d.localLabels).filter((f) => f.kind === kind);
  if ("word" in test && test.word === "none") return d.dates != null && facts.length === 0;
  const today = todayOf(ctx);
  return facts.some((f) => {
    if ("word" in test) {
      if (test.word === "overdue")
        return (
          kind === "due" &&
          (f.state === "open" || (f.state === "note" && !d.archived)) &&
          isPastDue(f.time, ctx)
        );
      const day = dayOfTime(f.time, ctx.zone);
      if (day === null) return false;
      if (test.word === "today") return day === today;
      if (test.word === "tomorrow") return day === addDays(today, 1);
      if (test.word === "week") return day >= today && day <= addDays(today, 6);
      return day.slice(0, 7) === today.slice(0, 7);
    }
    const day = dayOfTime(f.time, ctx.zone);
    if (day === null) return false;
    switch (test.cmp) {
      case "eq":
        return day >= test.from && day <= test.to;
      case "lt":
        return day < test.from;
      case "le":
        return day <= test.to;
      case "gt":
        return day > test.to;
      case "ge":
        return day >= test.from;
    }
  });
}

function matchesOne(
  f: SearchFilter,
  d: SearchDoc,
  ctx: DayContext,
  names: ReadonlySet<string> | undefined,
): boolean {
  switch (f.kind) {
    case "label":
      // Only a defined label counts: other `[...]` text in the note is plain text.
      return (
        (names?.has(f.value) === true ||
          d.localLabels?.some((l) => foldSearch(l) === f.value) === true) &&
        d.labelCandidates?.some((l) => foldSearch(l) === f.value) === true
      );
    case "topic":
      return d.topics.includes(f.value);
    case "color":
      return d.color === f.value;
    case "after":
      return d.modified >= f.time;
    case "before":
      return d.modified < f.time;
    case "is":
      return f.value === "archived" ? d.archived : d.pinned;
    case "has":
      if (f.value === "attachment") return d.hasAttachment === true;
      return liveDateFacts(d.dates, names, d.localLabels).some((x) => x.kind === f.value);
    case "due":
    case "start":
      return matchesDate(f.kind, f.test, d, ctx, names);
  }
}

/** Every filter must hold (a negated filter must not). */
export function matchesSearchFilters(
  filters: readonly SearchFilter[],
  doc: SearchDoc,
  ctx: DayContext = { now: Date.now() },
  labelNames?: ReadonlySet<string>,
): boolean {
  for (const f of filters) if (matchesOne(f, doc, ctx, labelNames) === f.negated) return false;
  return true;
}

/** An attachment embed (not a note embed, not inside code). */
function attachmentEmbeds(body: string): boolean {
  return findEmbeds(body).length > 0;
}

const ATTACHMENT_RE = /\]\(\s*<?(?:[^)\s>]*\/)?attachments\//u;

/**
 * Searchable facts of a note body: whether it embeds (`![[name]]`, FORMAT.md 6.5) or links an attachment. Bracket names are not indexed here: whether
 * `[name]` is a label depends on the defined label set (see `labelCandidates`).
 */
export function extractSearchFields(body: string): { hasAttachment: boolean } {
  const linked = body.includes("attachments/") && ATTACHMENT_RE.test(body);
  return { hasAttachment: linked || (body.includes("![[") && attachmentEmbeds(body)) };
}
