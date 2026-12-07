// Accepting and undoing a Dreaming proposal. Nothing enters a note before an explicit accept: the plan comes from
// `planDreamAccept` (refuses `stale` / `gone`), a revision of every touched note is saved first, and the card then
// offers Undo for as long as the note is exactly as the accept left it. Merge sends the second note to the trash
// (never deletes).
import {
  applyTextEdits,
  planDreamAccept,
  type DreamNote,
  type DreamProposal,
} from "@postapad/core";
import type { DreamRecord, DreamUndoStep } from "./store";

/** A note as stored right now: its parsed body and the exact text and rev it was read at. */
export interface DreamStoredNote {
  note: DreamNote;
  text: string;
  rev: string;
  trashed: boolean;
}

export interface DreamAcceptDeps {
  /** Saves text typed just before into the notes (so it is part of what is checked and of the revision). */
  flush(ids: readonly string[]): Promise<void>;
  /** The stored note, or null when it does not exist. A trashed note is returned with `trashed`. */
  read(id: string): Promise<DreamStoredNote | null>;
  /** Saves a revision of the note's text and returns its id. */
  saveRevision(id: string): Promise<string>;
  /** Writes the text (rejects when `expectedRev` is no longer the note's rev) and returns the new rev. */
  write(id: string, text: string, expectedRev: string): Promise<string>;
  trash(id: string): Promise<void>;
  untrash(id: string): Promise<void>;
  move(id: string, group: string): Promise<void>;
  restoreRevision(id: string, revisionId: string, expectedRev: string): Promise<void>;
  /** The text with its `updated` stamp refreshed (frontmatter only; unchanged when it cannot be written). */
  stamp(text: string): string;
  now(): number;
}

export type DreamAcceptResult =
  { ok: true; record: DreamRecord } | { ok: false; reason: "stale" | "gone" | "failed" };

/** Every note the proposal reads or changes. */
function touched(p: DreamProposal): string[] {
  const ids = new Set(Object.keys(p.bases));
  if (p.change.action === "link") ids.add(p.change.to.toUpperCase());
  return [...ids];
}

export async function acceptDream(
  rec: DreamRecord,
  deps: DreamAcceptDeps,
): Promise<DreamAcceptResult> {
  const p = rec.proposal;
  const ids = touched(p);
  await deps.flush(ids);
  const stored = new Map<string, DreamStoredNote | null>();
  for (const id of ids) {
    const n = await deps.read(id);
    stored.set(id, n && !n.trashed ? n : null);
  }
  const plan = planDreamAccept(p, (id) => stored.get(id.toUpperCase())?.note ?? null);
  if (!plan.ok) return plan;

  // Compute every new text first: nothing is touched when one of them cannot be made.
  const writes: { id: string; from: DreamStoredNote; text: string }[] = [];
  for (const e of plan.edits) {
    const from = stored.get(e.noteId.toUpperCase());
    if (!from) return { ok: false, reason: "gone" };
    const applied = applyTextEdits(from.note.body, e.edits);
    if (!applied.ok) return { ok: false, reason: "stale" };
    const prefix = from.text.slice(0, from.text.length - from.note.body.length);
    writes.push({ id: e.noteId.toUpperCase(), from, text: deps.stamp(prefix + applied.text) });
  }

  const undo: DreamUndoStep[] = [];
  const trashed: string[] = [];
  let moved: { noteId: string; from: string } | null = null;
  try {
    for (const w of writes) {
      const revisionId = await deps.saveRevision(w.id);
      const rev = await deps.write(w.id, w.text, w.from.rev);
      undo.push({ noteId: w.id, revisionId, rev });
    }
    for (const id of plan.trash) {
      await deps.saveRevision(id.toUpperCase());
      await deps.trash(id.toUpperCase());
      trashed.push(id.toUpperCase());
    }
    if (plan.move) {
      const n = stored.get(plan.move.noteId.toUpperCase());
      await deps.saveRevision(plan.move.noteId.toUpperCase());
      await deps.move(plan.move.noteId.toUpperCase(), plan.move.group);
      moved = { noteId: plan.move.noteId.toUpperCase(), from: n?.note.group ?? "" };
    }
  } catch {
    // Put back what this accept already did, as far as it can be; the card stays as it was.
    for (const id of trashed) await deps.untrash(id).catch(() => undefined);
    for (const u of undo.reverse())
      await deps.restoreRevision(u.noteId, u.revisionId, u.rev).catch(() => undefined);
    return { ok: false, reason: "failed" };
  }
  return {
    ok: true,
    record: {
      ...rec,
      state: "accepted",
      accepted: { at: deps.now(), undo, trashed, moved },
    },
  };
}

export type DreamUndoResult = "ok" | "changed" | "failed";

/**
 * Undo: restores the revision saved before the accept, but only while every note is still at the rev the accept left
 * (else "changed": the card then points to the note's history). Trashed notes come back; a moved note goes back.
 */
export async function undoDream(
  rec: DreamRecord,
  deps: DreamAcceptDeps,
): Promise<{ result: DreamUndoResult; record: DreamRecord }> {
  const a = rec.accepted;
  if (!a) return { result: "failed", record: rec };
  for (const u of a.undo) {
    const n = await deps.read(u.noteId);
    if (n?.trashed !== false || n.rev !== u.rev) return { result: "changed", record: rec };
  }
  if (a.moved) {
    const n = await deps.read(a.moved.noteId);
    const to = rec.proposal.change.action === "group" ? rec.proposal.change.to : null;
    if (n?.note.group !== to) return { result: "changed", record: rec };
  }
  try {
    for (const id of a.trashed) await deps.untrash(id);
    for (const u of a.undo) await deps.restoreRevision(u.noteId, u.revisionId, u.rev);
    if (a.moved) await deps.move(a.moved.noteId, a.moved.from);
  } catch {
    return { result: "failed", record: rec };
  }
  const reopened: DreamRecord = { ...rec, state: "open" };
  delete reopened.accepted;
  return { result: "ok", record: reopened };
}
