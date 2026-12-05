// Search query parser: plain terms plus operators (`label:` `topic:` `color:` `after:` `before:` `is:` `has:`).
// Pure TypeScript: no DOM, Node or Electron APIs. A query is a UI concern, not part of the file format.
import { topicKey } from "../format/parse";

export type SearchOperator = "label" | "topic" | "color" | "after" | "before" | "is" | "has";

export const SEARCH_OPERATORS: readonly SearchOperator[] = [
  "label",
  "topic",
  "color",
  "after",
  "before",
  "is",
  "has",
];

/** Values of `is:`. */
export const IS_VALUES = ["archived", "pinned"] as const;
/** Values of `has:`. */
export const HAS_VALUES = ["attachment"] as const;

export type SearchFilter = { readonly negated: boolean } & (
  | { readonly kind: "label" | "topic" | "color"; readonly value: string }
  | { readonly kind: "after" | "before"; readonly time: number }
  | { readonly kind: "is"; readonly value: (typeof IS_VALUES)[number] }
  | { readonly kind: "has"; readonly value: (typeof HAS_VALUES)[number] }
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
      offset = (oh * 60 + om) * 60_000 * (zone[0] === "-" ? -1 : 1);
    }
    time = utc - offset;
  }
  return Number.isFinite(time) ? time : null;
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
  while (end < q.length && !SPACE.test(q[end] as string)) end++;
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
    if (SPACE.test(query[i] as string)) {
      i++;
      continue;
    }
    const start = i;
    const head = /^(-?)([A-Za-z]+):/u.exec(query.slice(i, i + 40));
    if (head && OPERATORS.has((head[2] as string).toLowerCase())) {
      const v = readValue(query, i + head[0].length);
      const f = buildFilter((head[2] as string).toLowerCase(), v.value, head[1] === "-");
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
  /** Label names written as `[name]` in the body, folded. */
  readonly labels: readonly string[] | null;
  /** `topicKey` of every topic (the form `topic:` values are kept in). */
  readonly topics: readonly string[];
  readonly color: string;
  /** Last modified, epoch ms. */
  readonly modified: number;
  readonly archived: boolean;
  readonly pinned: boolean;
  readonly hasAttachment: boolean | null;
}

function matchesOne(f: SearchFilter, d: SearchDoc): boolean {
  switch (f.kind) {
    case "label":
      return d.labels !== null && d.labels.includes(f.value);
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
      return d.hasAttachment === true;
  }
}

/** Every filter must hold (a negated filter must not). */
export function matchesSearchFilters(filters: readonly SearchFilter[], doc: SearchDoc): boolean {
  for (const f of filters) if (matchesOne(f, doc) === f.negated) return false;
  return true;
}

const LABEL_RE = /(?<![[\]])\[([^[\]\r\n]{1,64})\](?![\](:[])/gu;
const ATTACHMENT_RE = /\]\(\s*<?(?:[^)\s>]*\/)?attachments\//u;

/** Searchable facts of a note body: the `[name]` labels (folded, unique) and whether it links an attachment. */
export function extractSearchFields(body: string): {
  labels: string[];
  hasAttachment: boolean;
} {
  const labels = new Set<string>();
  if (body.includes("[")) {
    for (const m of body.matchAll(LABEL_RE)) {
      const name = (m[1] as string).trim();
      if (name !== "") labels.add(foldSearch(name));
    }
  }
  return {
    labels: [...labels],
    hasAttachment: body.includes("attachments/") && ATTACHMENT_RE.test(body),
  };
}
