// What a storage backend appends to its history ledger (docs/LEDGER.md section 4): the lines of turning the
// ledger on (genesis and backfill, or catching up after it was off) and the helper that verifies a backend's own
// ledger against its revisions and notes. Pure TypeScript: no DOM, Node or Electron APIs.

import type { StorageBackend } from "../storage/types";
import { isContentKind, parseLedgerLine, type LedgerEvent } from "./format";
import { verifyLedger, type LedgerReport, type LedgerRevisionInput } from "./verify";

/** A stored revision, as backfill needs it (its text already hashed). */
export interface BackfillRevision {
  readonly noteId: string;
  readonly revId: string;
  /** Revision time: the order of a note's revisions (then the revision id). */
  readonly at: number;
  readonly contentSha256: string;
}

const byteCmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The events that bring a ledger up to date when it is turned on (section 4.5). `lines` are the ledger's stored
 * lines (only `genesis` for a new ledger); `revisions` every stored revision of the vault. Per note in ascending id
 * order: a `purge` when no revision of the note is left, else one `prune` (with the recorded hash) per recorded
 * revision that is gone, in `seq` order; then one `backfill` per present revision (oldest first, by time, then
 * revision id) without a standing content entry of the same hash. A new ledger gets one `backfill` per revision.
 * Unreadable lines are skipped. Same order as the Rust core's `plan_backfill`.
 */
export function planLedgerCatchUp(
  lines: readonly string[],
  revisions: readonly BackfillRevision[],
): LedgerEvent[] {
  // Per `<note> <revision>`: the newest content entry's hash and seq, while no prune or purge removed it.
  const standing = new Map<string, { noteId: string; revId: string; sha: string; seq: number }>();
  for (const line of lines) {
    const e = parseLedgerLine(line);
    if (typeof e === "string") continue;
    if (isContentKind(e.kind) && e.revId !== null && e.contentSha256 !== null)
      standing.set(`${e.noteId} ${e.revId}`, {
        noteId: e.noteId,
        revId: e.revId,
        sha: e.contentSha256,
        seq: e.seq,
      });
    else if (e.kind === "prune" && e.revId !== null) standing.delete(`${e.noteId} ${e.revId}`);
    else if (e.kind === "purge")
      for (const [key, s] of standing) if (s.noteId === e.noteId) standing.delete(key);
  }

  const byNote = new Map<string, BackfillRevision[]>();
  for (const r of revisions) {
    const list = byNote.get(r.noteId) ?? [];
    list.push(r);
    byNote.set(r.noteId, list);
  }
  const notes = [...new Set([...[...standing.values()].map((s) => s.noteId), ...byNote.keys()])];
  notes.sort(byteCmp);

  const events: LedgerEvent[] = [];
  for (const noteId of notes) {
    const revs = (byNote.get(noteId) ?? []).sort(
      (a, b) => a.at - b.at || byteCmp(a.revId, b.revId),
    );
    const gone = [...standing.values()]
      .filter((s) => s.noteId === noteId && !revs.some((r) => r.revId === s.revId))
      .sort((a, b) => a.seq - b.seq);
    if (revs.length === 0) {
      if (gone.length > 0) events.push({ kind: "purge", noteId, late: true });
    } else {
      for (const s of gone)
        events.push({
          kind: "prune",
          noteId,
          revId: s.revId,
          contentSha256: s.sha,
          late: true,
        });
    }
    for (const r of revs) {
      const s = standing.get(`${noteId} ${r.revId}`);
      if (s?.sha !== r.contentSha256)
        events.push({ kind: "backfill", noteId, revId: r.revId, contentSha256: r.contentSha256 });
    }
  }
  return events;
}

/**
 * The revisions and note texts a backend holds, as the verifier takes them (`noteIds`: only these notes). Reads
 * every revision text: meant for an explicit "Verify history", not for a hot path.
 */
export async function collectLedgerInput(
  backend: StorageBackend,
  noteIds?: readonly string[],
): Promise<{
  readonly revisions: LedgerRevisionInput[];
  readonly notes: { readonly noteId: string; readonly text: string }[];
}> {
  const ids =
    noteIds ??
    [...(await backend.list()), ...(await backend.list({ in: "trash" }))].map((n) => n.id);
  const records = await backend.readMany(ids);
  const revisions: LedgerRevisionInput[] = [];
  const notes: { noteId: string; text: string }[] = [];
  for (const rec of records) {
    if (!rec) continue;
    notes.push({ noteId: rec.id, text: rec.text });
    const history = await backend.listRevisions(rec.id);
    for (const info of history.revisions) {
      const r = await backend.readRevision(rec.id, info.id);
      revisions.push({ noteId: rec.id, revId: r.id, text: r.text });
    }
  }
  return { revisions, notes };
}

/**
 * Verifies a backend's own ledger (capability `ledger`) against its revisions and notes. `null` when the backend
 * has no ledger. `noteIds` limits the revision and note checks; the chain is always checked whole.
 */
export async function verifyBackendLedger(
  backend: StorageBackend,
  options: { readonly anchors?: readonly string[]; readonly noteIds?: readonly string[] } = {},
): Promise<LedgerReport | null> {
  if (backend.capabilities.ledger !== true || !backend.readLedger) return null;
  const status = await backend.ledgerStatus?.();
  if ((status?.ledgerId ?? null) === null) return null;
  const contents = await backend.readLedger();
  const input = await collectLedgerInput(backend, options.noteIds);
  return verifyLedger(contents.text, {
    ledgerId: contents.ledgerId,
    revisions: input.revisions,
    notes: input.notes,
    ...(options.anchors ? { anchors: options.anchors } : {}),
    ...(options.noteIds ? { noteIds: options.noteIds } : {}),
  });
}
