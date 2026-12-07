// Resolving a conflict through the app's storage: every write carries the rev that was read (`expectedRev`), the
// `Conflict:` note goes to the trash (never purged), and nothing is pushed here: the next Sync does that.
import { StorageError, displayTitle, parseNote } from "@postapad/core";
import { allEntries, flushPending, getBackend, saveText, trashNote } from "../../notes/store";
import { maskedError } from "../messages";
import { clearConflictPair, getConflictPairs } from "./pairs";
import { getSyncReport } from "./report-store";
import { isConflictTitle, keptBothText, localAsOriginal, sameOriginalTitle } from "./model";

export interface ConflictNoteInfo {
  readonly id: string;
  readonly title: string;
  readonly group: string;
}

/** Unresolved conflicts: live notes titled `Conflict: …` (the title is the only durable mark; the report is memory only). */
export function listConflictNotes(): ConflictNoteInfo[] {
  return allEntries()
    .filter((e) => e.trashedAt === null && isConflict(e.id, e.title))
    .map((e) => ({ id: e.id, title: e.title, group: e.group }));
}

/** A recorded pair, or (for copies made before pairs were recorded, or elsewhere) the `Conflict:` title. */
const isConflict = (id: string, title: string): boolean =>
  getConflictPairs()[id.toUpperCase()] !== undefined || isConflictTitle(title);

export const isConflictNote = (id: string): boolean => {
  const e = allEntries().find((x) => x.id === id.toUpperCase());
  return e?.trashedAt === null && isConflict(e.id, e.title);
};

/** The original notes a conflict copy may belong to: the report's record first, else live notes of the same title and group. */
export function originalCandidates(conflictId: string): string[] {
  const id = conflictId.toUpperCase();
  const paired = getConflictPairs()[id];
  const fromPair =
    paired === undefined
      ? undefined
      : allEntries().find((x) => x.id === paired && x.trashedAt === null)?.id;
  if (fromPair !== undefined) return [fromPair];
  const fromReport = getSyncReport()?.items.find(
    (i) => i.kind === "conflict-copy" && i.newNoteId?.toUpperCase() === id,
  )?.noteId;
  const entries = allEntries();
  if (fromReport !== undefined) {
    const e = entries.find((x) => x.id === fromReport.toUpperCase() && x.trashedAt === null);
    if (e) return [e.id];
  }
  const c = entries.find((x) => x.id === id);
  if (!c) return [];
  return entries
    .filter(
      (x) =>
        x.id !== id &&
        x.trashedAt === null &&
        x.group === c.group &&
        sameOriginalTitle(c.title, x.title),
    )
    .map((x) => x.id);
}

export interface ConflictTexts {
  readonly conflictText: string;
  readonly conflictRev: string;
  readonly remoteText: string;
  readonly remoteRev: string;
  /** The local text under the original's id and title. */
  readonly localText: string;
}

export async function loadConflict(conflictId: string, originalId: string): Promise<ConflictTexts> {
  await Promise.all([flushPending(conflictId), flushPending(originalId)]);
  const [c, o] = await Promise.all([getBackend().read(conflictId), getBackend().read(originalId)]);
  return {
    conflictText: c.text,
    conflictRev: c.rev,
    remoteText: o.text,
    remoteRev: o.rev,
    localText: localAsOriginal(c.text, o.text),
  };
}

export type ResolveResult = { ok: true } | { ok: false; reason: "changed" | "failed" };

async function fresh(id: string): Promise<{ text: string; rev: string }> {
  await flushPending(id);
  const r = await getBackend().read(id);
  return { text: r.text, rev: r.rev };
}

/** Writes `result` into the original, then trashes the `Conflict:` note. Stops with `changed` when either note moved since `seen`. */
export async function resolveWithText(
  conflictId: string,
  originalId: string,
  seen: Pick<ConflictTexts, "conflictRev" | "remoteRev">,
  result: string,
): Promise<ResolveResult> {
  try {
    const [c, o] = await Promise.all([fresh(conflictId), fresh(originalId)]);
    if (c.rev !== seen.conflictRev || o.rev !== seen.remoteRev)
      return { ok: false, reason: "changed" };
    if (result !== o.text) await saveText(originalId, result, o.rev);
    if (!(await trashNote(conflictId))) return { ok: false, reason: "failed" };
    await clearConflictPair(conflictId);
    return { ok: true };
  } catch (err) {
    if (err instanceof StorageError && err.code === "conflict")
      return { ok: false, reason: "changed" };
    console.warn("could not resolve the conflict:", maskedError(err));
    return { ok: false, reason: "failed" };
  }
}

/** Keeps both notes: the `Conflict:` mark goes, the copy is titled as a local copy. */
export async function resolveKeepBoth(
  conflictId: string,
  seen: Pick<ConflictTexts, "conflictRev"> | null,
): Promise<ResolveResult> {
  try {
    const c = await fresh(conflictId);
    if (seen !== null && c.rev !== seen.conflictRev) return { ok: false, reason: "changed" };
    const text = keptBothText(c.text);
    if (text === c.text) return { ok: false, reason: "failed" };
    await saveText(conflictId, text, c.rev);
    await clearConflictPair(conflictId);
    return { ok: true };
  } catch (err) {
    if (err instanceof StorageError && err.code === "conflict")
      return { ok: false, reason: "changed" };
    console.warn("could not resolve the conflict:", maskedError(err));
    return { ok: false, reason: "failed" };
  }
}

export const titleOf = (text: string): string => displayTitle(parseNote(text));
