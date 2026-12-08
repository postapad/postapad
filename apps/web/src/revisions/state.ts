// Revision history in the app: which notes keep a history (settings), snapshot and restore actions, the automatic
// snapshots, and the notices the user sees. Pruning by the retention rule is always reported here (never silent);
// a full storage stops automatic snapshots and says so, and never removes old snapshots to make room.
import {
  DEFAULT_RETENTION,
  StorageError,
  type RevisionInfo,
  type StorageBackend,
} from "@postapad/core";
import { getActiveEditor } from "../editor/commands";
import { getSession } from "../notes/session";
import { canWrite, flushPending, getBackend, getEntry, refreshNote } from "../notes/store";
import { editLocks } from "../windows/edit-lock-page";
import { getSettings, setSettings, subscribeSettings } from "../settings";
import { AutoSnapshots, DEFAULT_IDLE_MS } from "./auto";

// ---- which notes keep a history ----

export const historyForAll = (): boolean => getSettings().revisionHistory;
export function isTracked(noteId: string): boolean {
  const s = getSettings();
  return s.revisionHistory || s.revisionNotes.includes(noteId.toUpperCase());
}
/** Turns the history of one note on or off (only matters while the vault-wide switch is off). */
export function setNoteTracked(noteId: string, on: boolean): void {
  const id = noteId.toUpperCase();
  const list = getSettings().revisionNotes.filter((x) => x !== id);
  setSettings({ revisionNotes: on ? [...list, id] : list });
}

/** The backend, when it keeps revisions; else `null`. */
export function revisionBackend(): StorageBackend | null {
  try {
    const b = getBackend();
    return b.capabilities.revisions ? b : null;
  } catch {
    return null; // not started yet
  }
}
/** Snapshots and restores may be written in this tab now. */
export const canChangeHistory = (): boolean => revisionBackend() !== null && canWrite();

// ---- notices ----

export type RevisionNotice =
  | { readonly kind: "pruned"; readonly noteId: string; readonly count: number }
  | { readonly kind: "full"; readonly noteId: string };

let notices: readonly RevisionNotice[] = [];
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());
export const getRevisionNotices = (): readonly RevisionNotice[] => notices;
export function subscribeRevisionNotices(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function dismissRevisionNotice(n: RevisionNotice): void {
  notices = notices.filter((x) => x !== n);
  emit();
}

/** One notice per note and kind; pruning counts add up until dismissed. */
function notifyPruned(noteId: string, pruned: readonly RevisionInfo[]): void {
  if (pruned.length === 0) return;
  const old = notices.find((n) => n.kind === "pruned" && n.noteId === noteId);
  const count = pruned.length + (old?.kind === "pruned" ? old.count : 0);
  notices = [...notices.filter((n) => n !== old), { kind: "pruned", noteId, count }];
  emit();
}
function notifyFull(noteId: string): void {
  if (notices.some((n) => n.kind === "full")) return;
  notices = [...notices, { kind: "full", noteId }];
  emit();
}

// ---- actions ----

/** Storage was full at the last snapshot: automatic snapshots wait until a snapshot works again. */
let paused = false;

function handleFull(noteId: string, err: unknown): boolean {
  if (err instanceof StorageError && err.code === "quota-exceeded") {
    paused = true;
    notifyFull(noteId);
    return true;
  }
  return false;
}
function resumed(): void {
  if (!paused) return;
  paused = false;
  notices = notices.filter((n) => n.kind !== "full");
  emit();
}

/** Waits until no IME composition is going on in the editor (explicit commands may end one). */
async function settleEditor(noteId: string): Promise<void> {
  const ed = getActiveEditor();
  if (ed?.isComposing()) await ed.commitComposition();
  await flushPending(noteId);
}

export type SnapshotOutcome =
  | { readonly ok: true; readonly created: boolean; readonly revision: RevisionInfo }
  | { readonly ok: false; readonly reason: "full" | "read-only" | "trashed" | "failed" };

/** "Save snapshot now": the note's stored text after the editor's pending text was saved. */
export async function snapshotNow(noteId: string): Promise<SnapshotOutcome> {
  const b = revisionBackend();
  if (!b || !canWrite()) return { ok: false, reason: "read-only" };
  await settleEditor(noteId);
  try {
    const r = await b.saveRevision(noteId, { reason: "manual", retention: DEFAULT_RETENTION });
    resumed();
    notifyPruned(noteId, r.pruned);
    return { ok: true, created: r.created, revision: r.revision };
  } catch (err) {
    if (handleFull(noteId, err)) return { ok: false, reason: "full" };
    if (err instanceof StorageError && err.code === "trashed")
      return { ok: false, reason: "trashed" };
    console.warn("could not save a snapshot", err);
    return { ok: false, reason: "failed" };
  }
}

export type RestoreOutcome =
  | { readonly ok: true; readonly changed: boolean }
  | {
      readonly ok: false;
      readonly reason: "full" | "read-only" | "elsewhere" | "trashed" | "changed" | "failed";
    };

/**
 * Writes an older revision's text as the note's new text. The replaced text and the restored one both become
 * revisions in the same step, so history is never overwritten.
 */
export async function restoreRevision(noteId: string, revisionId: string): Promise<RestoreOutcome> {
  const b = revisionBackend();
  if (!b || !canWrite()) return { ok: false, reason: "read-only" };
  // Never under the editor of another window: that window edits the note (it is asked to come to the front).
  const r = await editLocks().whileEditable(noteId, () => restoreNow(b, noteId, revisionId));
  return r.ok ? r.value : { ok: false, reason: "elsewhere" };
}

async function restoreNow(
  b: NonNullable<ReturnType<typeof revisionBackend>>,
  noteId: string,
  revisionId: string,
): Promise<RestoreOutcome> {
  await settleEditor(noteId);
  try {
    const current = await b.read(noteId);
    const r = await b.restoreRevision(noteId, revisionId, {
      expectedRev: current.rev,
      retention: DEFAULT_RETENTION,
    });
    await refreshNote(r.summary.id);
    resumed();
    notifyPruned(r.summary.id, r.pruned);
    return { ok: true, changed: r.changed };
  } catch (err) {
    if (handleFull(noteId, err)) return { ok: false, reason: "full" };
    if (err instanceof StorageError && err.code === "trashed")
      return { ok: false, reason: "trashed" };
    if (err instanceof StorageError && err.code === "conflict")
      return { ok: false, reason: "changed" };
    console.warn("could not restore the revision", err);
    return { ok: false, reason: "failed" };
  }
}

/** The automatic snapshot of a tracked note (no editor flush: it copies what is stored). */
async function autoSnapshot(noteId: string): Promise<void> {
  const b = revisionBackend();
  if (!b || !canWrite() || getEntry(noteId)?.trashedAt != null) return;
  try {
    const r = await b.saveRevision(noteId, { reason: "auto", retention: DEFAULT_RETENTION });
    notifyPruned(noteId, r.pruned);
  } catch (err) {
    if (handleFull(noteId, err)) return;
    if (err instanceof StorageError && (err.code === "not-found" || err.code === "trashed")) return;
    console.warn("could not save an automatic snapshot", err);
  }
}

// ---- tamper-evident history (docs/LEDGER.md) ----

/** Ledger changes run one after another, in the order the setting changed (one writer). */
let ledgerQueue: Promise<void> = Promise.resolve();
/** The setting value last handed to the queue (`null`: none since the revisions started). */
let ledgerWanted: boolean | null = null;

/** True while the last attempt to bring the ledger in line with the setting failed (the panel says so). */
let ledgerFailed = false;
const ledgerFailureListeners = new Set<() => void>();
const setLedgerFailed = (failed: boolean): void => {
  if (failed === ledgerFailed) return;
  ledgerFailed = failed;
  for (const fn of [...ledgerFailureListeners]) fn();
};
/** Whether the tamper-evident history could not be turned on or off the last time it was tried. */
export const ledgerApplyFailed = (): boolean => ledgerFailed;
/** Calls `fn` when `ledgerApplyFailed()` changes. */
export function subscribeLedgerApply(fn: () => void): () => void {
  ledgerFailureListeners.add(fn);
  return () => ledgerFailureListeners.delete(fn);
}

/**
 * Brings the backend's ledger in line with the setting: on starts this device's ledger or continues it, off stops
 * appending and keeps it. A backend without the capability (or a sidecar that does not offer it yet) is left alone.
 * Only a tab that may write changes it; the backend keeps the state, so other tabs follow.
 *
 * Opening a vault again is not a turn-on: a backend that remembers its ledger as on (the folder vault's sidecar
 * client) resumes it by itself before the first call, and when this function still finds it off, continuing it
 * writes nothing for what changed while the app was closed. Only a real off-then-on catches up
 * (docs/LEDGER.md 4.5), and the verifier reports what that catch-up found.
 */
export function applyLedgerSetting(): Promise<void> {
  const b = revisionBackend();
  if (b?.capabilities.ledger !== true || !b.ledgerStatus || !b.setLedgerEnabled || !canWrite())
    return ledgerQueue;
  const want = getSettings().tamperEvidentHistory;
  if (want === ledgerWanted) return ledgerQueue; // most settings changes are about something else
  ledgerWanted = want;
  const status = b.ledgerStatus.bind(b);
  const set = b.setLedgerEnabled.bind(b);
  ledgerQueue = ledgerQueue
    .then(async () => {
      if ((await status()).enabled !== want) await set(want);
      setLedgerFailed(false);
    })
    .catch((err: unknown) => {
      ledgerWanted = null; // tried again at the next settings change
      setLedgerFailed(true);
      console.warn("could not apply the tamper-evident history setting", err);
    });
  return ledgerQueue;
}

// ---- automatic snapshots ----

let idleMs = DEFAULT_IDLE_MS;
/** Test hook: a shorter idle time. */
export function setIdleMsForTests(ms: number): void {
  idleMs = ms;
}

let auto: AutoSnapshots | null = null;

/** Starts the automatic snapshots (after the notes store is started). Returns a stop function. */
export function startRevisions(): () => void {
  if (auto) return () => undefined;
  const b = revisionBackend();
  if (!b) return () => undefined;
  const a = new AutoSnapshots({
    watch: (fn) => b.watch(fn),
    tracked: isTracked,
    enabled: () => !paused && canChangeHistory() && getSession().writable,
    composing: () => getActiveEditor()?.isComposing() ?? false,
    snapshot: autoSnapshot,
    idleMs: () => idleMs,
  });
  auto = a;
  void applyLedgerSetting();
  const offSettings = subscribeSettings(() => {
    a.retrack();
    void applyLedgerSetting();
  });
  const onHide = () => {
    if (document.visibilityState === "hidden") void a.flushDue();
  };
  document.addEventListener("visibilitychange", onHide);
  return () => {
    document.removeEventListener("visibilitychange", onHide);
    offSettings();
    a.dispose();
    auto = null;
    ledgerWanted = null;
  };
}

/** Notes with an automatic snapshot waiting (tests). */
export const pendingAutoSnapshots = (): string[] => auto?.pending() ?? [];
