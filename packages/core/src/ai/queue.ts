// Job queue order and suggestion application, as pure functions. The app holds the jobs and does the I/O;
// these decide what runs next and what an accepted suggestion does to the text, so order never depends on timing.
import type { AiJob, AiJobState, AiTextEdit } from "./types";

const FINISHED: ReadonlySet<AiJobState> = new Set(["done", "error", "cancelled"]);
export const isJobFinished = (j: Pick<AiJob, "state">): boolean => FINISHED.has(j.state);

/**
 * Ids of the jobs to start now: per provider, at most one running job; among the queued ones of a provider whose
 * job is not running, the one with the lowest `seq`. Result in `seq` order.
 */
export function selectRunnable(
  jobs: readonly Pick<AiJob, "id" | "seq" | "providerId" | "state">[],
): string[] {
  const busy = new Set<string>();
  for (const j of jobs) if (j.state === "running") busy.add(j.providerId);
  const next = new Map<string, { id: string; seq: number }>();
  for (const j of jobs) {
    if (j.state !== "queued" || busy.has(j.providerId)) continue;
    const cur = next.get(j.providerId);
    if (!cur || j.seq < cur.seq) next.set(j.providerId, { id: j.id, seq: j.seq });
  }
  return [...next.values()].sort((a, b) => a.seq - b.seq).map((x) => x.id);
}

/** Most finished jobs kept; older finished ones are dropped first (queued and running jobs are never dropped). */
export const MAX_FINISHED_JOBS = 40;

/** Removes the oldest finished jobs beyond `MAX_FINISHED_JOBS`, keeping the input order. */
export function pruneFinished<T extends Pick<AiJob, "seq" | "state">>(jobs: readonly T[]): T[] {
  const finished = jobs.filter(isJobFinished).sort((a, b) => b.seq - a.seq);
  if (finished.length <= MAX_FINISHED_JOBS) return [...jobs];
  const drop = new Set(finished.slice(MAX_FINISHED_JOBS));
  return jobs.filter((j) => !drop.has(j));
}

export type ApplyEditsResult =
  | { ok: true; text: string }
  /** `stale`: the note changed under the suggestion (the expected text is not there any more). */
  | { ok: false; reason: "range" | "overlap" | "stale"; index: number };

/**
 * Applies a text-edit suggestion to the current note text. All or nothing: refuses when a range is outside the
 * text, two ranges overlap, or a range no longer holds its `expected` text. The caller writes the result through
 * the normal save path as one undo step.
 */
export function applyTextEdits(text: string, edits: readonly AiTextEdit[]): ApplyEditsResult {
  const order = edits
    .map((e, i) => ({ e, i }))
    .sort((a, b) => a.e.from - b.e.from || a.e.to - b.e.to);
  let prevEnd = 0;
  for (const { e, i } of order) {
    const valid =
      Number.isInteger(e.from) &&
      Number.isInteger(e.to) &&
      e.from >= 0 &&
      e.to >= e.from &&
      e.to <= text.length;
    if (!valid) return { ok: false, reason: "range", index: i };
    if (e.from < prevEnd) return { ok: false, reason: "overlap", index: i };
    if (text.slice(e.from, e.to) !== e.expected) return { ok: false, reason: "stale", index: i };
    prevEnd = e.to;
  }
  let out = "";
  let pos = 0;
  for (const { e } of order) {
    out += text.slice(pos, e.from) + e.insert;
    pos = e.to;
  }
  return { ok: true, text: out + text.slice(pos) };
}
