// Pure, DOM-free command palette logic: text normalization, fuzzy matching, ranking and usage counts.
// Matching is done on NFC-normalized, case-folded text; Hangul also matches by jamo so a half-typed
// syllable (e.g. "새ㄹ") or a lone initial consonant (e.g. "ㅎ") still finds the title.

export const USAGE_KEY = "postapad:command-usage";
const USAGE_MAX_ENTRIES = 200;

export interface UsageEntry {
  /** Times run from the palette, menu or shortcut. */
  n: number;
  /** Epoch ms of the last run. */
  last: number;
}
export type UsageMap = Record<string, UsageEntry>;

/** NFC + lower case + collapsed whitespace. */
export const normalizeText = (s: string): string =>
  s.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();

const WORD_START = /[\s\-_/.:·]/;

/** Subsequence score of `q` in `text` (both already normalized), or null when not a subsequence. */
function subsequenceScore(q: string, text: string): number | null {
  let score = 0;
  let ti = 0;
  let prev = -2;
  for (const ch of q) {
    const at = text.indexOf(ch, ti);
    if (at < 0) return null;
    score += 1;
    if (at === prev + 1) score += 3; // contiguous run
    if (at === 0 || WORD_START.test(text[at - 1]!)) score += 2; // word start
    prev = at;
    ti = at + ch.length;
  }
  return score;
}

/** Higher is better; null = no match. An empty query matches everything with score 0. */
export function matchScore(query: string, title: string): number | null {
  const q = normalizeText(query);
  if (!q) return 0;
  const text = normalizeText(title);
  if (text === q) return 1000;
  if (text.startsWith(q)) return 800;
  const idx = text.indexOf(q);
  if (idx >= 0) return idx === 0 || WORD_START.test(text[idx - 1]!) ? 600 : 500;
  const sub = subsequenceScore(q, text);
  if (sub !== null) return 100 + sub;
  // Jamo fallback. NFKD also maps typed compatibility jamo (e.g. "ㅎ") to the conjoining jamo inside syllables.
  const qd = q.normalize("NFKD");
  const td = text.normalize("NFKD");
  if (td.includes(qd)) return 300;
  const subD = subsequenceScore(qd, td);
  return subD === null ? null : 50 + subD;
}

export function recordUse(usage: UsageMap, id: string, now: number): UsageMap {
  const next: UsageMap = { ...usage, [id]: { n: (usage[id]?.n ?? 0) + 1, last: now } };
  const ids = Object.keys(next);
  if (ids.length > USAGE_MAX_ENTRIES) {
    ids
      .sort((a, b) => next[a]!.last - next[b]!.last)
      .slice(0, ids.length - USAGE_MAX_ENTRIES)
      .forEach((k) => Reflect.deleteProperty(next, k));
  }
  return next;
}

/** Tolerant parse: anything unexpected is dropped, never thrown. */
export function parseUsage(json: string | null | undefined): UsageMap {
  if (!json) return {};
  try {
    const v: unknown = JSON.parse(json);
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: UsageMap = {};
    for (const [id, e] of Object.entries(v as Record<string, unknown>)) {
      const r = e as Partial<UsageEntry> | null;
      if (r && Number.isFinite(r.n) && Number.isFinite(r.last) && r.n! > 0)
        out[id] = { n: Math.floor(r.n!), last: r.last! };
    }
    return out;
  } catch {
    return {};
  }
}

export interface PaletteItem {
  id: string;
  title: string;
}

/**
 * Filter and order items. Empty query: most used first, then most recent, then registry order.
 * With a query: best match first, usage breaks ties.
 */
export function rankItems<T extends PaletteItem>(
  items: readonly T[],
  query: string,
  usage: UsageMap,
): T[] {
  const rows: { item: T; score: number; order: number }[] = [];
  items.forEach((item, order) => {
    const score = matchScore(query, item.title);
    if (score !== null) rows.push({ item, score, order });
  });
  rows.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ua = usage[a.item.id];
    const ub = usage[b.item.id];
    if ((ub?.n ?? 0) !== (ua?.n ?? 0)) return (ub?.n ?? 0) - (ua?.n ?? 0);
    if ((ub?.last ?? 0) !== (ua?.last ?? 0)) return (ub?.last ?? 0) - (ua?.last ?? 0);
    return a.order - b.order;
  });
  return rows.map((r) => r.item);
}

/** Next index in a list of `len` items for an arrow key; wraps. */
export function moveIndex(cur: number, dir: 1 | -1, len: number): number {
  if (len <= 0) return 0;
  return (cur + dir + len) % len;
}
