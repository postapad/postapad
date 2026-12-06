// Writing a connection between two stickers, and taking it away. A connection is a note link in the source note
// (docs/FORMAT.md 6.3): connecting appends one id link on a new last line, disconnecting removes the link text the
// user confirmed. Both are one ordinary save of the source note (read again just before, written against the rev
// it was read at, `updated` set like any edit), so a note that changed meanwhile is never overwritten, and both
// can be undone while the note is as they left it. Nothing is written without an explicit user action.
import { findNoteLinks, formatDateTime, updateMetadata, type NoteLinkTarget } from "@postapad/core";
import { splitForEditor } from "../editor/note-split";
import { resolveLink } from "../notes/backlinks";
import { canWrite, flushPending, getEntry, readNote, saveText } from "../notes/store";
import { appendNoteLink, connectionLink, linksTo, removeNoteLinks, type Edge } from "./edges";
import { editLocks } from "../windows/edit-lock-page";

/** The note a link points at: an id link names it, a title link must match exactly one note outside the Trash. */
export function resolveEdgeTarget(target: NoteLinkTarget): string | null {
  if (target.kind === "id") return target.id.toUpperCase();
  const found = resolveLink(target);
  return found.state === "ok" ? (found.keys[0] ?? null) : null;
}

export type EdgeFailure = "readonly" | "elsewhere" | "unsupported" | "changed" | "failed";

/** Runs a change of note `id` only while no other window edits it (see edit-lock.ts). */
async function unlessElsewhere<T>(
  id: string,
  fn: () => Promise<T>,
): Promise<T | { status: "elsewhere" }> {
  const r = await editLocks().whileEditable(id, fn);
  return r.ok ? r.value : { status: "elsewhere" };
}
export type ConnectOutcome =
  | { status: "linked"; undo: () => Promise<boolean> }
  | { status: "exists" }
  | { status: EdgeFailure };

const stamp = (text: string, now: () => Date): string => {
  try {
    return updateMetadata(text, { updated: formatDateTime(now()) });
  } catch {
    return text; // the frontmatter cannot be rewritten: the text alone is saved
  }
};

/** Puts the note back as it was, if nobody changed it since the write that produced `rev`. */
async function undoWrite(id: string, before: string, rev: string): Promise<boolean> {
  const r = await unlessElsewhere(id, () => undoNow(id, before, rev));
  return r === true;
}

async function undoNow(id: string, before: string, rev: string): Promise<boolean> {
  try {
    await flushPending(id);
    const rec = await readNote(id);
    if (rec?.rev !== rev || rec.trashedAt != null || rec.readOnly != null) return false;
    await saveText(id, before, rec.rev);
    return true;
  } catch (err) {
    console.warn("board: could not undo the change", err);
    return false;
  }
}

async function writable(id: string) {
  if (!canWrite()) return null;
  await flushPending(id); // text still held by an editor is written first
  const rec = await readNote(id);
  return rec && rec.trashedAt == null && rec.readOnly == null ? rec : null;
}

/** Adds a link from `sourceId` to `targetId` at the end of the source note, unless it already links there. */
export async function connectNotes(
  sourceId: string,
  targetId: string,
  now: () => Date = () => new Date(),
): Promise<ConnectOutcome> {
  return unlessElsewhere(sourceId, () => connectNow(sourceId, targetId, now));
}

async function connectNow(
  sourceId: string,
  targetId: string,
  now: () => Date,
): Promise<ConnectOutcome> {
  try {
    const rec = await writable(sourceId);
    const target = getEntry(targetId);
    if (!rec) return { status: "readonly" };
    if (target?.trashedAt !== null) return { status: "failed" };
    const { body } = splitForEditor(rec.text);
    if (linksTo(body, findNoteLinks(body), targetId, resolveEdgeTarget).length > 0)
      return { status: "exists" };
    const appended = appendNoteLink(
      rec.text,
      connectionLink(targetId, target.untitled ? "" : target.title),
    );
    if (appended === null) return { status: "unsupported" };
    const rev = await saveText(rec.id, stamp(appended, now), rec.rev);
    return { status: "linked", undo: () => undoWrite(rec.id, rec.text, rev) };
  } catch (err) {
    console.warn("board: could not connect the notes", err);
    return { status: "changed" };
  }
}

/** What removing an edge would take out of the source note: the exact link texts. */
export interface DisconnectPlan {
  source: string;
  target: string;
  links: string[];
}

export async function planDisconnect(
  edge: Pick<Edge, "source" | "target">,
): Promise<DisconnectPlan | null> {
  try {
    await flushPending(edge.source);
    const rec = await readNote(edge.source);
    if (!rec) return null;
    const { body } = splitForEditor(rec.text);
    const links = linksTo(body, findNoteLinks(body), edge.target, resolveEdgeTarget).map(
      (l) => l.raw,
    );
    return links.length === 0 ? null : { source: edge.source, target: edge.target, links };
  } catch (err) {
    console.warn("board: could not read the note", err);
    return null;
  }
}

export type DisconnectOutcome =
  { status: "removed"; count: number; undo: () => Promise<boolean> } | { status: EdgeFailure };

/** Removes the links the user confirmed; when the note no longer has exactly those, nothing is changed. */
export async function applyDisconnect(
  plan: DisconnectPlan,
  now: () => Date = () => new Date(),
): Promise<DisconnectOutcome> {
  return unlessElsewhere(plan.source, () => disconnectNow(plan, now));
}

async function disconnectNow(plan: DisconnectPlan, now: () => Date): Promise<DisconnectOutcome> {
  try {
    const rec = await writable(plan.source);
    if (!rec) return { status: "readonly" };
    const { body } = splitForEditor(rec.text);
    const found = linksTo(body, findNoteLinks(body), plan.target, resolveEdgeTarget);
    if (found.length !== plan.links.length || found.some((l, i) => l.raw !== plan.links[i]))
      return { status: "changed" };
    const next = stamp(removeNoteLinks(rec.text, found), now);
    const rev = await saveText(rec.id, next, rec.rev);
    return { status: "removed", count: found.length, undo: () => undoWrite(rec.id, rec.text, rev) };
  } catch (err) {
    console.warn("board: could not remove the link", err);
    return { status: "changed" };
  }
}
