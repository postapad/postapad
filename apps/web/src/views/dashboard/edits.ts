// Revision loader for the edits column and the "sort by edits" count. One cache per (note, note rev, day) and a
// FIFO queue with a small concurrency cap; results never depend on the order requests finish (I-27).
import { useEffect, useState } from "preact/hooks";
import { EDIT_DAYS, dayKey, editsPerDay } from "@postapad/core";
import { allEntries } from "../../notes/store";
import { revisionBackend } from "../../revisions/state";
import { getSettings, subscribeSettings } from "../../settings";

/** The edits column (and the Edits sort) exist only when the store keeps revisions and the history is on. */
export function editsVisible(): boolean {
  return getSettings().revisionHistory && revisionBackend() !== null;
}

export function useEditsVisible(): boolean {
  const [, set] = useState(0);
  useEffect(() => subscribeSettings(() => set((n) => n + 1)), []);
  return editsVisible();
}

const MAX_IN_FLIGHT = 4;
const cache = new Map<string, readonly number[]>();

const cacheKey = (id: string, rev: string, now: number): string => `${id}|${rev}|${dayKey(now)}`;

/** Edits per day for one note (EDIT_DAYS values, oldest first); throws when the history cannot be read. */
async function load(id: string, rev: string, now: number): Promise<readonly number[]> {
  const key = cacheKey(id, rev, now);
  const hit = cache.get(key);
  if (hit) return hit;
  const b = revisionBackend();
  if (!b) throw new Error("no revisions");
  const hist = await b.listRevisions(id);
  const series = editsPerDay(hist.revisions, { now }, EDIT_DAYS);
  if (cache.size > 5000) cache.clear();
  cache.set(key, series);
  return series;
}

interface Job {
  id: string;
  rev: string;
  done: (series: readonly number[] | null) => void;
  cancelled: boolean;
}
const queue: Job[] = [];
let inFlight = 0;

function pump(): void {
  while (inFlight < MAX_IN_FLIGHT && queue.length > 0) {
    const job = queue.shift()!;
    if (job.cancelled) continue;
    inFlight++;
    void load(job.id, job.rev, Date.now())
      .then(
        (s) => s,
        () => null, // shown as an em dash; the next time the row appears it asks again
      )
      .then((s) => {
        inFlight--;
        if (!job.cancelled) job.done(s);
        pump();
      });
  }
}

/** The cached series, or null when it is not loaded yet. */
export const cachedEdits = (id: string, rev: string): readonly number[] | null =>
  cache.get(cacheKey(id, rev, Date.now())) ?? null;

/** Queues a read (FIFO). Returns a cancel function; a cancelled job that has not started never runs. */
export function requestEdits(
  id: string,
  rev: string,
  done: (series: readonly number[] | null) => void,
): () => void {
  const job: Job = { id, rev, done, cancelled: false };
  queue.push(job);
  pump();
  return () => {
    job.cancelled = true;
  };
}

/**
 * Edits in the last EDIT_DAYS days of every note in `ids`. Reads one note after the other in the given order
 * (explicit order, I-27) and resolves only when all are counted; a note whose history cannot be read counts 0.
 */
export async function countAllEdits(
  ids: readonly string[],
  onProgress: (done: number, total: number) => void,
): Promise<ReadonlyMap<string, number>> {
  const out = new Map<string, number>();
  const now = Date.now();
  const revs = new Map(allEntries().map((e) => [e.id, e.rev]));
  const revOf = (id: string): string => revs.get(id) ?? "";
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]!;
    try {
      const series = await load(id, revOf(id), now);
      out.set(
        id,
        series.reduce((a, n) => a + n, 0),
      );
    } catch {
      out.set(id, 0);
    }
    onProgress(i + 1, ids.length);
  }
  return out;
}
