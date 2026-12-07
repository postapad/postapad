// Dream candidates found without AI (pure, deterministic: the clock is passed in, nothing is random).
//
// Four kinds: `duplicate` (near-identical bodies), `related` (shared rare words, not linked), `unfinished`
// (open checkboxes/labels in a stale or overdue note), `orphan` (no links in or out). Trashed notes and notes in an
// excluded group are never a candidate and never listed in one.
import { findCheckboxes } from "../../content/checkboxes";
import { findLabelMatches } from "../../content/labels";
import { findLinks } from "../../links/find";
import { isCodeNote } from "../../format/accessors";
import type { ParsedNote } from "../../format/parse";
import type { GroupPath } from "../../format/types";
import { dreamCandidateId, isDreamExcluded } from "./score";
import type { DreamCandidate, DreamOpenItem } from "./types";

/**
 * Whether Dreaming must leave the note alone: a read-only note (unsupported format version, never rewritten) or a
 * code note (its body has no labels or links). Such a note is never a candidate and an accept that would change it
 * is refused.
 */
export function isDreamLocked(note: ParsedNote): boolean {
  return note.readOnly !== null || isCodeNote(note.metadata.known);
}

/** A note as the candidate finder sees it (mirrors `fixtures/ai/dream/vault.json`). */
export interface DreamCandidateNote {
  id: string;
  title: string;
  group: GroupPath;
  /** Text after the frontmatter. */
  body: string;
  /** ISO time of the last change. */
  updated: string;
  /** Due date (`YYYY-MM-DD` or ISO time) or null. */
  due: string | null;
  trashed: boolean;
}

export interface DreamCandidateOptions {
  /** The current time: a Date, epoch ms or an ISO string. Never read from the clock here. */
  now: Date | number | string;
  /** Groups whose notes (and sub-groups) are never used. */
  exclude: readonly GroupPath[];
  /** The vault's defined labels (names without brackets). */
  labels: readonly string[];
}

export const DREAM_DUPLICATE_THRESHOLD = 0.8;
/** A note counts as stale for `unfinished` after this many days without a change. */
export const DREAM_STALE_DAYS = 30;
const SHINGLE = 5;
const MIN_DUPLICATE_CHARS = 40;
const MIN_ORPHAN_CHARS = 20;
const MAX_ITEMS = 8;
const MAX_NEIGHBOURS = 2;

const DAY = 86_400_000;
const toMs = (t: Date | number | string): number =>
  t instanceof Date ? t.getTime() : typeof t === "number" ? t : Date.parse(t);

const STOP = new Set(
  (
    "the and for with that this from have has had are was were will would can could not but you your about into " +
    "over then than them they their there here what when where which who how all any some more most also just " +
    "very been being its our out one two get got put use used"
  ).split(" "),
);

/** Lower-case NFC words: letters/digits, at least 3 long (2 for CJK), not numbers, not stop words. */
function words(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text
    .normalize("NFC")
    .toLowerCase()
    .matchAll(/[\p{L}\p{N}]+/gu)) {
    const w = m[0];
    if (/^\p{N}+$/u.test(w) || STOP.has(w)) continue;
    const cjk = /[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(w);
    if (w.length >= (cjk ? 2 : 3)) out.add(w);
  }
  return out;
}

function shingles(body: string): Set<string> {
  const s = body.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
  const out = new Set<string>();
  for (let i = 0; i + SHINGLE <= s.length; i++) out.add(s.slice(i, i + SHINGLE));
  return out;
}

/** Jaccard similarity of two sets. */
function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  let inter = 0;
  for (const x of small) if (big.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

const pairKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);

function lineBounds(body: string, offset: number): [number, number] {
  const from = body.lastIndexOf("\n", offset - 1) + 1;
  let to = body.indexOf("\n", offset);
  if (to === -1) to = body.length;
  if (body[to - 1] === "\r") to--;
  return [from, to];
}

/** Open items of one note: unticked checkboxes and open labels, one per line, in body order. */
function openItems(
  n: DreamCandidateNote,
  labels: readonly string[],
  overdue: boolean,
): DreamOpenItem[] {
  const found: { at: number; why: DreamOpenItem["why"] }[] = [];
  for (const c of findCheckboxes(n.body)) {
    if (!c.checked) found.push({ at: c.from, why: overdue ? "past-due" : "open-checkbox" });
  }
  for (const l of findLabelMatches(n.body, labels)) {
    if (!l.resolved) found.push({ at: l.from, why: overdue ? "past-due" : "open-label" });
  }
  found.sort((a, b) => a.at - b.at);
  const items: DreamOpenItem[] = [];
  const seen = new Set<number>();
  for (const f of found) {
    const [a, b] = lineBounds(n.body, f.at);
    if (seen.has(a)) continue;
    seen.add(a);
    const text = n.body.slice(a, b);
    if (text.trim() !== "") items.push({ noteId: n.id, text, why: f.why });
    if (items.length >= MAX_ITEMS) break;
  }
  return items;
}

/**
 * The candidates for `notes`, sorted by kind then id. Pure: the same notes, options and `now` always give the same
 * list. Strength is 0..1 (see `DreamCandidate.strength`).
 */
export function findDreamCandidates(
  notes: readonly DreamCandidateNote[],
  opts: DreamCandidateOptions,
): DreamCandidate[] {
  const now = toMs(opts.now);
  const live = notes
    .filter((n) => !n.trashed && !isDreamExcluded(n.group, opts.exclude))
    .map((n) => ({ ...n, id: n.id.toUpperCase() }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const out: DreamCandidate[] = [];
  const emit = (c: Omit<DreamCandidate, "id">): void => {
    out.push({ ...c, id: dreamCandidateId(c.kind, c.notes) });
  };

  // Links, by note id, over every note that is not in the trash (local computation only; nothing is sent).
  const byTitle = new Map<string, string>();
  for (const n of notes) {
    if (!n.trashed) byTitle.set(n.title.normalize("NFC").toLowerCase().trim(), n.id.toUpperCase());
  }
  const linked = new Set<string>();
  const hasLink = new Set<string>();
  for (const n of notes) {
    if (n.trashed) continue;
    const from = n.id.toUpperCase();
    const scan = findLinks(n.body);
    const targets: string[] = [];
    for (const l of scan.notes) {
      if (l.target.kind === "id") targets.push(l.target.id.toUpperCase());
      else {
        const t = byTitle.get(l.target.title.normalize("NFC").toLowerCase().trim());
        if (t !== undefined) targets.push(t);
      }
    }
    for (const e of scan.noteEmbeds) targets.push(e.id.toUpperCase());
    for (const to of targets) {
      if (to === from) continue;
      linked.add(pairKey(from, to));
      hasLink.add(from);
      hasLink.add(to);
    }
  }

  // Duplicates: shingle similarity of whole bodies, pairs only.
  const sh = new Map(live.map((n) => [n.id, shingles(n.body)] as const));
  const duplicates = new Set<string>();
  for (let i = 0; i < live.length; i++) {
    const a = live[i]!;
    const sa = sh.get(a.id)!;
    if (a.body.trim().length < MIN_DUPLICATE_CHARS) continue;
    for (let j = i + 1; j < live.length; j++) {
      const b = live[j]!;
      const sb = sh.get(b.id)!;
      if (b.body.trim().length < MIN_DUPLICATE_CHARS) continue;
      // Jaccard >= t needs the smaller set to be at least t times the bigger one.
      if (Math.min(sa.size, sb.size) < DREAM_DUPLICATE_THRESHOLD * Math.max(sa.size, sb.size))
        continue;
      const sim = jaccard(sa, sb);
      if (sim < DREAM_DUPLICATE_THRESHOLD) continue;
      duplicates.add(pairKey(a.id, b.id));
      emit({ kind: "duplicate", notes: [a.id, b.id], strength: Math.min(1, sim) });
    }
  }

  // Related: at least two rare words in common, no link either way, not a duplicate pair.
  const terms = new Map(live.map((n) => [n.id, words(`${n.title}\n${n.body}`)] as const));
  const df = new Map<string, string[]>();
  for (const n of live) {
    for (const w of terms.get(n.id)!) {
      const list = df.get(w);
      if (list) list.push(n.id);
      else df.set(w, [n.id]);
    }
  }
  const rareMax = Math.max(2, Math.floor(live.length * 0.05));
  const shared = new Map<string, string[]>();
  for (const [w, ids] of df) {
    if (ids.length < 2 || ids.length > rareMax) continue;
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const k = pairKey(ids[i]!, ids[j]!);
        const list = shared.get(k);
        if (list) list.push(w);
        else shared.set(k, [w]);
      }
    }
  }
  const neighbours = new Map<string, { id: string; n: number }[]>();
  for (const [k, ws] of [...shared].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (ws.length < 2 || linked.has(k) || duplicates.has(k)) continue;
    const [a, b] = k.split("|") as [string, string];
    const strength = ws.length / (ws.length + 3);
    emit({ kind: "related", notes: [a, b], strength, terms: [...ws].sort().slice(0, 8) });
    for (const [x, y] of [
      [a, b],
      [b, a],
    ] as const) {
      const l = neighbours.get(x) ?? [];
      l.push({ id: y, n: ws.length });
      neighbours.set(x, l);
    }
  }

  // Unfinished: open items in a note that was not touched for 30 days or is past its due date.
  for (const n of live) {
    const dueMs = n.due === null ? NaN : Date.parse(n.due);
    const overdue = Number.isFinite(dueMs) && dueMs < now;
    const stale = now - Date.parse(n.updated) >= DREAM_STALE_DAYS * DAY;
    if (!overdue && !stale) continue;
    const items = openItems(n, opts.labels, overdue);
    if (items.length === 0) continue;
    emit({ kind: "unfinished", notes: [n.id], strength: 1, items });
  }

  // Orphans: no link in or out. The nearest unlinked notes by shared words ride along so a link can be proposed.
  for (const n of live) {
    if (hasLink.has(n.id) || n.body.trim().length < MIN_ORPHAN_CHARS) continue;
    const near = (neighbours.get(n.id) ?? [])
      .sort((x, y) => y.n - x.n || (x.id < y.id ? -1 : 1))
      .slice(0, MAX_NEIGHBOURS)
      .map((x) => x.id);
    emit({ kind: "orphan", notes: [n.id, ...near], strength: 1 });
  }

  const order = { duplicate: 0, related: 1, unfinished: 2, orphan: 3 } as const;
  return out.sort(
    (a, b) => order[a.kind] - order[b.kind] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}
