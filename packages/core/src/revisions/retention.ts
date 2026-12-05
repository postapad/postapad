// Retention of local revisions (docs/STORAGE.md §3 Revisions). Pure: decides which revisions a backend removes when
// it applies a policy. Backends apply it only inside `saveRevision`/`restoreRevision` and report every removal, so
// pruning is never silent.
// Pure TypeScript: no DOM, Node or Electron APIs.

import type { EpochMs, RetentionPolicy, RevisionReason } from "../storage/types";

export const DAY_MS = 86_400_000;
export const WEEK_MS = 7 * DAY_MS;

/** The default policy: keep everything for 7 days, then one per day until 90 days, then one per week; 200 at most. */
export const DEFAULT_RETENTION: Readonly<RetentionPolicy> = Object.freeze({
  keepAllDays: 7,
  dailyDays: 90,
  cap: 200,
});

/** How many pruning records a backend keeps per note (newest first); older records are dropped. */
export const PRUNE_LOG_LIMIT = 50;

/** What the planner needs to know about a revision. */
export interface RetentionItem {
  readonly id: string;
  readonly at: EpochMs;
  readonly reason: RevisionReason;
}

/** Checks a policy's numbers; anything invalid falls back to the default value of that field. */
export function normalizeRetention(policy: Partial<RetentionPolicy> | undefined): RetentionPolicy {
  const d = DEFAULT_RETENTION;
  const int = (v: unknown, min: number, fallback: number): number =>
    typeof v === "number" && Number.isInteger(v) && v >= min ? v : fallback;
  const keepAllDays = int(policy?.keepAllDays, 0, d.keepAllDays);
  return {
    keepAllDays,
    dailyDays: Math.max(keepAllDays, int(policy?.dailyDays, 0, d.dailyDays)),
    cap: int(policy?.cap, 1, d.cap),
  };
}

/**
 * The revisions to remove under `policy` at time `now`, oldest first. `protect` ids are never removed (the
 * revisions the current call just made). The newest revision (by `at`, then by position) is never removed.
 *
 * - `auto` revisions younger than `keepAllDays` are kept. Between `keepAllDays` and `dailyDays` the newest one of
 *   each UTC day is kept; older ones keep the newest of each 7-day period counted from the epoch. Buckets are
 *   absolute (not relative to `now`), so a kept revision is not thinned again as time passes.
 * - Revisions of other reasons (`manual`, `restore`, `before-restore`) are not thinned.
 * - Then, while more than `cap` remain, the oldest `auto` revision goes, and only after the last `auto` one the
 *   oldest other one.
 */
export function planRetention(
  items: readonly RetentionItem[],
  now: EpochMs,
  policy: RetentionPolicy,
  protect: ReadonlySet<string> = new Set(),
): RetentionItem[] {
  const p = normalizeRetention(policy);
  // Oldest first; equal times keep their given order.
  const sorted = items
    .map((item, i) => ({ item, i }))
    .sort((a, b) => a.item.at - b.item.at || a.i - b.i);
  const newest = sorted.length > 0 ? sorted[sorted.length - 1]!.item.id : null;
  const keep = (item: RetentionItem): boolean => item.id === newest || protect.has(item.id);

  const removed = new Set<string>();
  // Thinning: walk newest to oldest; the first `auto` revision seen in a bucket is that bucket's newest.
  const seen = new Set<string>();
  for (let k = sorted.length - 1; k >= 0; k--) {
    const item = sorted[k]!.item;
    if (item.reason !== "auto") continue;
    const age = now - item.at;
    if (age < p.keepAllDays * DAY_MS) continue;
    const bucket =
      age < p.dailyDays * DAY_MS
        ? `d${Math.floor(item.at / DAY_MS)}`
        : `w${Math.floor(item.at / WEEK_MS)}`;
    if (seen.has(bucket)) {
      if (!keep(item)) removed.add(item.id);
    } else seen.add(bucket);
  }

  // Cap: oldest `auto` first, then the oldest of the rest.
  let left = sorted.length - removed.size;
  for (const autoPass of [true, false]) {
    for (const { item } of sorted) {
      if (left <= p.cap) break;
      if (removed.has(item.id) || keep(item) || (item.reason === "auto") !== autoPass) continue;
      removed.add(item.id);
      left--;
    }
  }
  return sorted.filter(({ item }) => removed.has(item.id)).map(({ item }) => item);
}
