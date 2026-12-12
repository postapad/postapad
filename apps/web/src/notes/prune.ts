// Removing the notes that never had any content. Only one case is automatic: a note the main window created with
// "New note", that nobody typed into, when the user moves on to another note.
//
//   - The stored bytes are still exactly what `createNote` wrote, there is no history, attachment or link to it, and
//     no other window edits it: it is deleted for good (it only undoes the creation; nothing of the user's is lost).
//   - Only whitespace was typed (and nothing else exists for it): it goes to the Trash like any removed note.
//   - Anything else (text, a title, topics, any other key, a snapshot with text, an attachment, a link to it, an open
//     note window, a doubt of any kind): the note is kept.
//
// The decision is `decidePrune`, a function of facts read through `PruneFacts` so tests can feed every combination.
import { isPristine, type StorageBackend } from "@postapad/core";
import { t } from "../i18n";
import { getSettings } from "../settings";
import { showToast } from "../shell/toast";
import { names } from "../profiles/active";
import { getBindingStatus, isLiveNote } from "../editor/binding";
import { noteLockName } from "../windows/route";
import { editLocks } from "../windows/edit-lock-page";
import { WRITER_ID, whenWriterGone } from "../storage/writer-liveness";
import { backlinksOf } from "./backlinks";
import { liveRepoHistory, type RepoHistory } from "./prune-repo";
import {
  discardNewNote,
  flushPending,
  getBackend,
  getEntry,
  allEntries,
  getNotesState,
  readNote,
  restoreNote,
  selectedId,
  subscribeNotes,
  trashNote,
} from "./store";

export type PruneOutcome = "delete" | "trash" | "keep";

/** The facts `decidePrune` needs about one note. Every one must be answered; an error means "keep". */
export interface PruneFacts {
  /** The stored text and rev, and whether the note is in the Trash; null when the note does not exist. */
  read(id: string): Promise<{ text: string; rev: string; trashed: boolean } | null>;
  /** The note has an attachment (also one in the trash). */
  hasAttachments(id: string): Promise<boolean>;
  /** `none`: no revision. `blank`: only revisions with no content. `content`: some revision has content. */
  history(id: string): Promise<"none" | "blank" | "content">;
  /** Another note links or embeds it (the link index is complete). `unknown`: the index is not complete yet. */
  linked(id: string): "yes" | "no" | "unknown";
  /** Another window edits the note. */
  editedElsewhere(id: string): Promise<boolean>;
}

/**
 * What may happen to a note that was created blank with rev `createdRev`. `delete` only when nothing at all happened
 * to it; `trash` when it still has no content but its bytes changed (whitespace typed, a revision of nothing);
 * otherwise `keep`.
 */
export async function decidePrune(
  facts: PruneFacts,
  id: string,
  createdRev: string,
): Promise<PruneOutcome> {
  try {
    const rec = await facts.read(id);
    if (!rec || rec.trashed) return "keep";
    if (!isPristine(rec.text)) return "keep";
    if (facts.linked(id) !== "no") return "keep";
    if (await facts.hasAttachments(id)) return "keep";
    if (await facts.editedElsewhere(id)) return "keep";
    const history = await facts.history(id);
    if (history === "content") return "keep";
    return history === "none" && rec.rev === createdRev ? "delete" : "trash";
  } catch {
    return "keep";
  }
}

/** The facts from the app: the open store, the link index, the Web Locks of the note windows. */
export function liveFacts(
  backend: StorageBackend = getBackend(),
  repoHistory: (id: string) => Promise<RepoHistory> = liveRepoHistory,
): PruneFacts {
  return {
    async read(id) {
      const rec = await readNote(id);
      return rec ? { text: rec.text, rev: rec.rev, trashed: rec.trashedAt !== null } : null;
    },
    async hasAttachments(id) {
      if (!backend.capabilities.blobs) return false;
      return (await backend.listBlobs(id, { includeTrashed: true })).length > 0;
    },
    // The local revisions and, on a vault backed up to git, the commits of the note's file: any of them with
    // content means the note had text once. A repository that cannot be read throws, which keeps the note.
    async history(id) {
      const repo = await repoHistory(id);
      if (repo === "content") return "content";
      let local: "none" | "blank" = "none";
      if (backend.capabilities.revisions) {
        const { revisions } = await backend.listRevisions(id);
        if (revisions.length > 0) local = "blank";
        for (const r of revisions) {
          const full = await backend.readRevision(id, r.id);
          if (!isPristine(full.text)) return "content";
        }
      }
      return repo === "blank" || local === "blank" ? "blank" : "none";
    },
    linked(id) {
      if (!getNotesState().indexed) return "unknown";
      return backlinksOf(id).length > 0 ? "yes" : "no";
    },
    async editedElsewhere(id) {
      if (isLiveNote(id)) return true;
      const locks = (globalThis.navigator as { locks?: LockManager } | undefined)?.locks;
      if (!locks?.query) return false;
      const held = (await locks.query()).held ?? [];
      return held.some((h) => h.name === noteLockName(id)) && !editLocks().holds(id);
    },
  };
}

// ---- the note this window created and has not left yet ----

interface Tracked {
  id: string;
  rev: string;
}
let tracked: Tracked | null = null;
let started = false;
const LEAVE_DELAY_MS = 400;

const recordKey = (writer: string): string => names().newNotePrefix + writer;

function lsStore(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}
function writeRecord(t: Tracked | null): void {
  const ls = lsStore();
  if (!ls) return;
  try {
    if (t) ls.setItem(recordKey(WRITER_ID), JSON.stringify(t));
    else ls.removeItem(recordKey(WRITER_ID));
  } catch {
    /* storage unavailable: the note is then simply kept */
  }
}

/**
 * This window created note `id` with "New note" and shows it. Call right after `createNote`. Notes made by other
 * paths (a note window, AI, import, a template, a link) are never tracked and so never removed here.
 */
export function trackNewNote(id: string): void {
  const rev = getEntry(id.toUpperCase())?.rev;
  if (rev === undefined) return;
  tracked = { id: id.toUpperCase(), rev };
  writeRecord(tracked);
}

/** The note is selected or bound to an editor again (checked right before and during the change itself). */
function shownAgain(id: string): boolean {
  const k = id.toUpperCase();
  return selectedId()?.toUpperCase() === k || getBindingStatus().id?.toUpperCase() === k;
}

/** Runs the decision for one note and acts on it. True when the note was removed (either way). */
export async function pruneNote(
  id: string,
  createdRev: string,
  facts: PruneFacts = liveFacts(),
  cameBack: (id: string) => boolean = shownAgain,
): Promise<PruneOutcome> {
  await flushPending(id); // text typed just before is saved first, so it counts
  const outcome = await decidePrune(facts, id, createdRev);
  try {
    if (outcome === "delete") {
      // Only the rev that was read counts: a write that lands in between makes this fail and the note stays.
      const rec = await readNote(id);
      if (rec?.rev !== createdRev) return "keep";
      return (await discardNewNote(id, createdRev, () => cameBack(id))) ? "delete" : "keep";
    }
    if (outcome === "trash") {
      const rec = await readNote(id);
      if (!rec) return "keep";
      return (await trashNote(id, { expectedRev: rec.rev, abortIf: () => cameBack(id) }))
        ? "trash"
        : "keep";
    }
  } catch (err) {
    console.warn("pruning an empty note stopped", err); // a conflict or a vault problem: the note stays
  }
  return "keep";
}

function onLeave(t: Tracked): void {
  setTimeout(() => {
    // Still away: the selection did not come back and no editor shows the note.
    if (selectedId()?.toUpperCase() === t.id || getBindingStatus().id?.toUpperCase() === t.id) {
      tracked = t;
      writeRecord(t);
      return;
    }
    if (!getSettings().discardUntouchedNewNotes) return;
    void pruneNote(t.id, t.rev);
  }, LEAVE_DELAY_MS);
}

/** Records left by windows that are gone (closed on an untouched new note) are judged like a leave. */
function processLeftovers(): void {
  const ls = lsStore();
  if (!ls) return;
  const prefix = names().newNotePrefix;
  const found: { writer: string; rec: Tracked }[] = [];
  try {
    for (let i = 0; i < ls.length; i++) {
      const key = ls.key(i);
      if (!key?.startsWith(prefix)) continue;
      const writer = key.slice(prefix.length);
      if (writer === WRITER_ID) continue;
      try {
        const v = JSON.parse(ls.getItem(key) ?? "null") as Partial<Tracked> | null;
        if (v && typeof v.id === "string" && typeof v.rev === "string")
          found.push({ writer, rec: { id: v.id, rev: v.rev } });
        else ls.removeItem(key);
      } catch {
        ls.removeItem(key);
      }
    }
  } catch {
    return;
  }
  for (const { writer, rec } of found) {
    // Waits in the background until that window is gone (a reload takes a moment), holding its lock meanwhile.
    void whenWriterGone(writer, async () => {
      if (getSettings().discardUntouchedNewNotes && getNotesState().indexed) {
        await pruneNote(rec.id, rec.rev);
      }
      try {
        ls.removeItem(recordKey(writer));
      } catch {
        /* ignore */
      }
    });
  }
}

/**
 * Main window only: watches the selection (a tracked note that is no longer selected is judged) and, once the notes
 * are indexed, judges the records of closed windows.
 */
export function startPruning(): void {
  if (started) return;
  started = true;
  subscribeNotes(() => {
    if (!tracked || selectedId()?.toUpperCase() === tracked.id) return;
    const t = tracked;
    tracked = null;
    writeRecord(null);
    onLeave(t);
  });
  const off = subscribeNotes(() => {
    if (!getNotesState().indexed) return;
    off();
    processLeftovers();
  });
  sweepAtStart();
}

// ---- the sweep: notes that never had content, found among all notes ----

/** Notes the sweep leaves alone: the open note, the one just created here, and (at start) anything edited lately. */
const START_MIN_AGE_MS = 10 * 60 * 1000;

/**
 * Moves every note that never had content to the Trash (never a permanent delete: the sweep passes no created rev, so
 * `decidePrune` can only answer `trash` or `keep`). Returns the ids moved. A note the open window shows, or edited in
 * the last `minAgeMs`, is skipped.
 */
export async function sweepEmptyNotes(
  opts: { minAgeMs?: number; facts?: PruneFacts } = {},
): Promise<string[]> {
  const facts = opts.facts ?? liveFacts();
  const now = Date.now();
  const open = selectedId()?.toUpperCase();
  const moved: string[] = [];
  for (const e of allEntries()) {
    if (e.trashedAt !== null || !e.untitled || e.id === open || e.id === tracked?.id) continue;
    if (opts.minAgeMs !== undefined && now - e.modified < opts.minAgeMs) continue;
    try {
      const rec = await readNote(e.id);
      if (rec?.trashedAt !== null) continue;
      if ((await decidePrune(facts, e.id, "")) !== "trash") continue;
      if (await trashNote(e.id, { expectedRev: rec.rev, abortIf: () => shownAgain(e.id) }))
        moved.push(e.id);
    } catch (err) {
      console.warn("cleaning up an empty note stopped", err); // the note stays
    }
  }
  return moved;
}

/** Runs the sweep and tells the user how many notes went to the Trash, with Undo. */
export async function cleanUpEmptyNotes(opts: { minAgeMs?: number } = {}): Promise<number> {
  if (!getNotesState().indexed) {
    showToast(t("prune.notReady", "Postapad is still reading your notes. Try again in a moment."));
    return 0;
  }
  const moved = await sweepEmptyNotes(opts);
  if (moved.length === 0) {
    if (opts.minAgeMs === undefined) showToast(t("prune.none", "No empty notes found."));
    return 0;
  }
  showToast(
    t("prune.moved", "Moved {count} empty notes to the trash", { count: String(moved.length) }),
    {
      label: t("toast.undo", "Undo"),
      run: () =>
        void Promise.all(moved.map((id) => restoreNote(id))).catch((err: unknown) =>
          console.warn("restore failed", err),
        ),
    },
    10000,
  );
  return moved.length;
}

/** At start, with `pruneEmptyNotes` on, once the notes are indexed (the link index must be complete). */
export function sweepAtStart(): void {
  const off = subscribeNotes(() => {
    if (!getNotesState().indexed) return;
    off();
    if (getSettings().pruneEmptyNotes)
      void cleanUpEmptyNotes({
        // The e2e flag lets a test sweep a note it made a moment ago.
        minAgeMs: (globalThis as { __postapadE2E?: boolean }).__postapadE2E ? 0 : START_MIN_AGE_MS,
      });
  });
}
