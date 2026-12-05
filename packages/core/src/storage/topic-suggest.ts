// Topic suggestions: given what is being typed and the topics already in use, find the existing topics
// to offer, so near-duplicates ("프로젝트" / "프로젝트들", "Design" / "design", "ml" / "machine-learning") are
// picked instead of created again. Pure TypeScript: no DOM, Node or Electron APIs.

import { normalizeTopics, topicKey } from "../format/parse";
import { trimWhitespace } from "../format/lines";

/** The part of a `TopicEntry` the suggestions read. */
export interface TopicCandidate {
  readonly key: string;
  readonly label: string;
  readonly count: number;
}

/** Why a topic is suggested, best first. */
export type TopicMatchKind =
  "exact" | "prefix" | "contains" | "abbreviation" | "similar" | "popular";

export interface TopicSuggestion extends TopicCandidate {
  readonly kind: TopicMatchKind;
}

export interface SuggestTopicsOptions {
  /** Most suggestions to return (default 8). */
  readonly limit?: number;
  /** Topic keys (`topicKey`) to leave out, e.g. the ones the note already has. */
  readonly exclude?: ReadonlySet<string>;
}

const KIND_RANK: Record<TopicMatchKind, number> = {
  exact: 0,
  prefix: 1,
  contains: 2,
  abbreviation: 2,
  similar: 3,
  popular: 4,
};

/**
 * The form two topics are compared in: the topic key with compatibility and canonical decomposition, so a
 * Hangul syllable becomes its jamo and a lone jamo (a half-typed syllable) lines up with the syllable it
 * starts. Prefix and edit distance work on this form.
 */
export function topicCompareForm(topic: string): string {
  return topicKey(topic).normalize("NFKD");
}

/** Levenshtein distance between two strings, counted in UTF-16 code points. */
export function editDistance(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  if (x.length === 0) return y.length;
  if (y.length === 0) return x.length;
  let prev = Array.from({ length: y.length + 1 }, (_, i) => i);
  for (let i = 1; i <= x.length; i++) {
    const row = [i];
    for (let j = 1; j <= y.length; j++) {
      const cost = x[i - 1] === y[j - 1] ? 0 : 1;
      row.push(Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + cost));
    }
    prev = row;
  }
  return prev[y.length]!;
}

/** Edits allowed between two topics of this length (in compare-form characters) to call them similar. */
function allowedEdits(length: number): number {
  return length < 4 ? 0 : length < 8 ? 1 : 2;
}

function initials(key: string): string {
  return key
    .split(/[\s\-_./]+/u)
    .filter((w) => w !== "")
    .map((w) => Array.from(w)[0]!)
    .join("");
}

function kindOf(query: string, candidate: TopicCandidate): TopicMatchKind | null {
  const qKey = topicKey(query);
  if (candidate.key === qKey) return "exact";
  const q = topicCompareForm(query);
  const c = topicCompareForm(candidate.key);
  if (c.startsWith(q)) return "prefix";
  const qLen = Array.from(q).length;
  if (qLen >= 2 && c.includes(q)) return "contains";
  if (qLen >= 2 && qLen <= 6 && /^[\p{L}\p{N}]+$/u.test(qKey) && initials(candidate.key) === qKey) {
    return "abbreviation";
  }
  // The query is the topic plus a few more characters (a plural or particle: 프로젝트 -> 프로젝트들).
  const cLen = Array.from(c).length;
  if (cLen >= 3 && q.startsWith(c) && qLen - cLen <= 3) return "similar";
  if (qLen >= 2 && cLen >= 3 && !c.includes(q) && q.includes(c)) return "similar";
  if (editDistance(q, c) <= allowedEdits(Math.min(qLen, cLen))) return "similar";
  // Syllable-level typo: one wrong or extra syllable in a longer Korean topic.
  const qs = qKey.normalize("NFC");
  const cs = candidate.key.normalize("NFC");
  if (Math.min(Array.from(qs).length, Array.from(cs).length) >= 3 && editDistance(qs, cs) <= 1)
    return "similar";
  return null;
}

/**
 * Existing topics worth offering for `query`: exact, prefix and substring matches, initials of a hyphenated
 * topic ("ml" for machine-learning) and near-duplicates by a small edit distance. Comparison is NFC +
 * case-folded and Hangul-aware (jamo level). With an empty query, the most used topics. Best match first,
 * then the most used topic, then key order.
 */
export function suggestTopics(
  query: string,
  topics: readonly TopicCandidate[],
  options: SuggestTopicsOptions = {},
): TopicSuggestion[] {
  const limit = options.limit ?? 8;
  const exclude = options.exclude;
  const empty = topicKey(query) === "";
  const out: TopicSuggestion[] = [];
  for (const topic of topics) {
    if (exclude?.has(topic.key)) continue;
    const kind = empty ? "popular" : kindOf(query, topic);
    if (kind !== null) out.push({ ...topic, kind });
  }
  out.sort(
    (a, b) =>
      KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
      b.count - a.count ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
  return out.slice(0, limit);
}

/** Whether `query` names a topic already in `topics` (same `topicKey`), i.e. nothing new would be created. */
export function topicExists(query: string, topics: readonly TopicCandidate[]): boolean {
  const key = topicKey(query);
  return key !== "" && topics.some((t) => t.key === key);
}

/**
 * `topics` with every topic equal to `from` replaced by `to`, in the same place; a `to` the note already
 * has just removes `from`. The result is the value for `updateMetadata({ topics })`.
 */
export function mergeTopicInList(topics: readonly string[], from: string, to: string): string[] {
  const k = topicKey(from);
  const target = trimWhitespace(to);
  return normalizeTopics(topics.map((t) => (topicKey(t) === k ? target : t)));
}
