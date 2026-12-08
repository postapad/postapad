// Edits per day from a note's revisions (the dashboard sparkline).
// Pure TypeScript: no DOM, Node or Electron APIs.

import { addDays, dayKey, todayOf, type DayContext } from "../content/day";
import type { RevisionInfo } from "../storage/types";
import { EDIT_DAYS } from "./types";

/** A revision that records an edit: `auto`, `manual`, `before-ai` or `restore` (not the safety copy before a restore). */
export function isEditRevision(r: Pick<RevisionInfo, "reason">): boolean {
  return (
    r.reason === "auto" ||
    r.reason === "manual" ||
    r.reason === "before-ai" ||
    r.reason === "restore"
  );
}

/** Edits per local day, oldest first, length `days`, last = today (in `ctx.zone`). */
export function editsPerDay(
  revisions: readonly Pick<RevisionInfo, "at" | "reason">[],
  ctx: DayContext,
  days: number = EDIT_DAYS,
): number[] {
  const n = Math.max(0, Math.floor(days));
  const out = new Array<number>(n).fill(0);
  if (n === 0) return out;
  const today = todayOf(ctx);
  const slot = new Map<string, number>();
  for (let i = 0; i < n; i++) slot.set(addDays(today, i - (n - 1)), i);
  for (const r of revisions) {
    if (!isEditRevision(r)) continue;
    const i = slot.get(dayKey(r.at, ctx.zone));
    if (i !== undefined) out[i]!++;
  }
  return out;
}
