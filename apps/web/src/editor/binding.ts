// Binds the editor to the selected stored note.
//
// * The editor holds the full stored text, but the BOM and frontmatter (the "prefix") are protected with
//   setLockedPrefix: no edit can touch them, so typing cannot corrupt metadata. The editor's prefix carries no user
//   intent, so a save writes the prefix of the stored version it is based on plus the editor body (byte-exact, CRLF
//   and Korean included): a metadata change made meanwhile is never written back over. Metadata changes only go
//   through store actions; when one lands while the note is open, the new prefix is adopted in place (body, caret
//   and undo history are kept). A closing `---` that ends the file without a line break gets one in the editor
//   only (editorPrefix), so typing never joins it; the break is written once the body has text (joinNote).
// * Edits go through the SaveScheduler (500 ms debounce, synchronous localStorage mirror that records the base
//   rev, flush on visibilitychange/pagehide). A debounced save never interrupts an IME composition: it waits and
//   retries. Only a page that is hidden or going away writes the text as it is.
// * Every write names the rev it is based on. On a conflict the stored version is re-read: if only the frontmatter
//   (or nothing) changed elsewhere the edit is applied on top of it; otherwise the editor stops and the user
//   chooses which version stays here. The other one is saved as a new note, so no version is dropped.
// * A tab that becomes writable (the other tab closed) re-reads the open note before editing is enabled.
// * The frontmatter `updated` value is set when an edit session ends, not by every debounced save: after a pause
//   in typing (idle), on blur, when the page is hidden or going away, on a note switch and on an explicit save. It
//   is set only if the body differs from the body the current `updated` value describes (typing and deleting the
//   same text changes nothing), never during an IME composition (a blur during one waits for compositionend; a page
//   that is hidden or going away ends the session anyway, with the composed text as it stands), and only that
//   value's bytes change. The new frontmatter is shown in place like any metadata change, so the caret
//   and the undo history stay.
import { StorageError, type NoteRecord } from "@postapad/core";
import { requestPersistentStorage } from "../pwa/offline";
import { copyTitle, createCopy } from "../notes/recovery";
import { isVaultWritable, subscribeSession } from "../notes/session";
import {
  addBeforeChange,
  getBackend,
  getEntry,
  openNote,
  readNote,
  refreshNote,
  saveText,
  selectedId,
  subscribeNotes,
} from "../notes/store";
import { SaveScheduler } from "../storage/save-scheduler";
import { setSaveNow } from "./save-now";
import { editLocks } from "../windows/edit-lock-page";
import { WRITER_ID } from "../storage/writer-liveness";
import type { Claim, LockState, TakeoverFailure } from "../windows/edit-lock";
import type { EditorAdapter } from "./adapter";
import { editorPrefix, joinNote, splitForEditor } from "./note-split";
import { codeLanguageOf, isCodeText } from "./code-mode";
import { lineOffset, subscribeReveal, takeReveal } from "./reveal";
import { nowStamp, stampPrefix, updatedRaw } from "./updated-stamp";

export type ReadOnlyReason =
  | "none-selected"
  | "loading"
  | "trashed"
  | "format"
  | "other-window"
  | "moved"
  | "conflict"
  | "missing"
  /** A live session's policy gives read access only (view mode, blocked note, another editor in exclusive mode). */
  | "policy";

export interface ConflictInfo {
  id: string;
  /** The editor text at the time of the conflict (not stored). */
  mineBody: string;
  mineText: string;
  minePrefix: string;
  /** The stored version that appeared meanwhile. */
  theirsText: string;
  theirsBody: string;
  theirsPrefix: string;
  theirsRev: string;
}

export interface BindingStatus {
  id: string | null;
  readOnly: ReadOnlyReason | null;
  conflict: ConflictInfo | null;
  /** The last save failed; the text is kept (mirror) and retried. */
  saveFailed: boolean;
  /** A note that was trashed elsewhere while edited: the unsaved text became this copy. */
  copiedAs: string | null;
  /** A resolution (copy creation) failed. */
  resolveFailed: boolean;
  /**
   * The open note no longer exists in storage (purged elsewhere). Saving it stopped; the text stays in the editor
   * and in the pending mirror. "notice" offers saving it as a new note; "saved" confirms that it was.
   */
  missing: "notice" | "saved" | null;
  /** The last "take over editing" could not be done; the reason (the note stays read-only here). */
  takeoverFailed: TakeoverFailure | "load" | null;
}

const initial: BindingStatus = {
  id: null,
  readOnly: "none-selected",
  conflict: null,
  saveFailed: false,
  copiedAs: null,
  resolveFailed: false,
  missing: null,
  takeoverFailed: null,
};
/** What the app-wide editor (the main pane's binding) reports; sticker bindings report to their own owner. */
let status: BindingStatus = initial;
const listeners = new Set<() => void>();
export const getBindingStatus = (): BindingStatus => status;
/** Notes the user typed into in this window since `clearUserEdited` (a pull from git or a save in another window does not count). */
const userEdited = new Set<string>();
export const hasUserEdited = (id: string): boolean => userEdited.has(id.toUpperCase());
export const clearUserEdited = (id: string): void => void userEdited.delete(id.toUpperCase());
/** The binding of the main editor pane (the "Take over editing" command and banner act on it). */
let primaryTakeOver: (() => Promise<void>) | null = null;
export const takeOverShown = (): Promise<void> => primaryTakeOver?.() ?? Promise.resolve();
/** The main editor pane's binding: the stored text its editor's text of `id` is based on (see shownBase). */
let primaryBase: ((id: string) => string | null) | null = null;
/**
 * The stored text (as this window last loaded or saved it) that the main editor's text of note `id` is based on;
 * null when the main editor does not show that note. Not the file as it is now: a change made outside the app that
 * the editor has not reloaded yet is not part of it, so a diff against this base is only what was typed here.
 */
export const shownBase = (id: string): string | null => primaryBase?.(id.toUpperCase()) ?? null;
export function subscribeBinding(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * Notes this device hosts in a live share. The live session's hub is their only writer: a binding schedules no save
 * and sets no `updated` stamp for them, and never puts stored text back into the editor (the live document is
 * newer). When sharing ends the binding catches up with what the hub stored.
 */
const liveNotes = new Set<string>();
const liveListeners = new Set<() => void>();
/** What a live note's hub last stored, handed to the binding as the note stops being live (see setLiveNote). */
const handedBack = new Map<string, { rev: string; text: string }>();
/**
 * `stored` (when a note stops being live): the rev and text the hub last wrote, which the editor shows. The binding
 * takes them as its base at once, so the next edit saves on top of them and the stored text is not reloaded.
 */
export function setLiveNote(
  id: string,
  live: boolean,
  stored?: { rev: string; text: string },
): void {
  const key = id.toUpperCase();
  if (live === liveNotes.has(key)) return;
  if (live) liveNotes.add(key);
  else liveNotes.delete(key);
  if (!live && stored) handedBack.set(key, stored);
  for (const fn of [...liveListeners]) fn();
  handedBack.delete(key);
}
export const isLiveNote = (id: string): boolean => liveNotes.has(id.toUpperCase());
/** Called when a note starts or stops being live here (or a local guest's state changes). */
export function subscribeLive(fn: () => void): () => void {
  liveListeners.add(fn);
  return () => liveListeners.delete(fn);
}

/**
 * Notes this window edits as a guest of another window of this device that shares them (collab/local-share.ts). The
 * edit lock is held by that window, whose hub writes the note; this window's editor is bound to a replica and stays
 * editable without the lock. Always also a live note here (no save, no stored text put back).
 */
const localGuests = new Set<string>();
export function setLocalGuest(id: string, on: boolean): void {
  const key = id.toUpperCase();
  if (on === localGuests.has(key)) return;
  if (on) localGuests.add(key);
  else localGuests.delete(key);
  for (const fn of [...liveListeners]) fn();
}
export const isLocalGuest = (id: string): boolean => localGuests.has(id.toUpperCase());

interface Known {
  rev: string;
  prefix: string;
  body: string;
}
interface Parts {
  prefix: string;
  body: string;
}

/** Thrown by a write that must stay pending (unresolved conflict). */
class Held extends Error {}
/** Thrown by a debounced write that found an IME composition in progress: retried shortly, never forced. */
class Deferred extends Error {}

const RETRY_MS = 5000;
const COMPOSING_RETRY_MS = 500;
/** A pause in typing this long ends an edit session (the frontmatter `updated` value is set). */
export const IDLE_STAMP_MS = 10_000;

export interface NoteBindingOptions {
  /** Clock for the `updated` value (tests). */
  now?: () => Date;
  idleMs?: number;
  /**
   * Which note this binding follows (default: the note selected in the notes list, which the main editor pane
   * shows). A sticker editor passes its own note here and calls `retarget()` when it changes. Such a binding is
   * not the primary one: it reports its status to its owner only, and it does not take the app-wide hooks (save
   * command, reveal requests, the app-wide status).
   */
  target?: () => string | null;
}

export class NoteBinding {
  private id: string | null = null;
  /** Last requested selection (undefined: nothing requested yet). */
  private requested: string | null | undefined;
  private seq = 0;
  private seqBusy = false;
  private applying = false;
  private writing = 0;
  /** > 0 while a flush must write now (page hidden or going away, dispose): no waiting for a composition. */
  private urgent = 0;
  /** Re-reading the open note after this tab became writable; editing stays off until it is done. */
  private syncing = false;
  private wasWritable: boolean;
  /** The prefix currently locked in the editor (may lag behind the stored one until it can be adopted). */
  private shownPrefix = "";
  private readonly known = new Map<string, Known>();
  private readonly parts = new Map<string, Parts>();
  private readonly conflicts = new Map<string, ConflictInfo>();
  /** Notes found gone from storage: no save is attempted for them (no retry loop); the text stays pending. */
  private readonly missing = new Set<string>();
  /** The edit lock of the shown note (one Web Lock per note decides which window edits it). */
  private claim: Claim | null = null;
  private lastLock: LockState = "none";
  /** "Save as a new note" is running (a second click must not make a second copy). */
  private savingMissing = false;
  /** Notes whose absence from the index is being checked with a direct read. */
  private readonly confirming = new Set<string>();
  /**
   * Notes whose edits onEdit dropped: typed while the note was live here and the editor was not bound to its
   * document (a hub still starting). Cleared once the editor is bound to it (the session carries the text) or shows
   * the note afresh; keepUnboundTyping saves only such text.
   */
  private readonly unbound = new Set<string>();
  private retry: ReturnType<typeof setTimeout> | null = null;
  private readonly later = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly offs: (() => void)[] = [];
  private readonly scheduler: SaveScheduler;
  private disposed = false;
  /** Per note: the body that its stored `updated` value describes (the body at load or at the last stamp). */
  private readonly stamped = new Map<string, string>();
  /** Notes whose next write ends an edit session: it sets `updated` (if the body changed). */
  private readonly stampWanted = new Set<string>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly now: () => Date;
  private readonly idleMs: number;
  private readonly target: () => string | null;
  private readonly primary: boolean;
  private own: BindingStatus = { ...initial };
  private readonly ownListeners = new Set<() => void>();

  constructor(
    private readonly editor: EditorAdapter,
    options: NoteBindingOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.idleMs = options.idleMs ?? IDLE_STAMP_MS;
    this.primary = options.target === undefined;
    this.target = options.target ?? selectedId;
    this.scheduler = new SaveScheduler({
      write: (id, text) => this.persist(id, text),
      onError: (id, err) => this.onSaveError(id, err),
      baseOf: (id) => this.known.get(id)?.rev,
      writer: WRITER_ID, // this page's own mirror entries (another window editing the note has its own)
    });
    this.wasWritable = isVaultWritable();
    this.offs.push(this.bindPageEvents());
    this.offs.push(editor.onChange((value) => this.onEdit(value)));
    this.offs.push(editor.onFocusChange((focused) => this.onFocus(focused)));
    this.offs.push(subscribeNotes(() => this.onStore()));
    this.offs.push(subscribeSession(() => this.onSession()));
    // A live share ended: catch up with what its hub stored.
    liveListeners.add(this.onLive);
    this.offs.push(() => liveListeners.delete(this.onLive));
    const locks = editLocks();
    this.offs.push(locks.subscribe(() => this.onLock()));
    this.offs.push(locks.onLost((id) => this.onLockLost(id)));
    this.offs.push(
      locks.addYieldHook((id) => {
        if (id !== this.id || this.disposed) return null;
        return {
          busy: this.writing > 0 || this.scheduler.hasPending(id) || this.editor.isComposing(),
          // A composition in progress is committed (or ends) before the editor turns read-only: never cut off.
          settle: () => this.editor.commitComposition(),
          write: async () => {
            this.clearIdle();
            this.markStamp(id);
            await this.flushNow(id);
            // The scheduler keeps text it could not store (storage error, conflict, note gone) and resolves anyway:
            // such text must not be handed over as if it were stored. The holder keeps the note.
            if (this.scheduler.hasPending(id) || this.conflicts.has(id) || this.missing.has(id))
              throw new Error("the note could not be stored");
          },
        };
      }),
    );
    if (this.primary) this.offs.push(subscribeReveal(() => !this.seqBusy && this.applyReveal()));
    // Store actions on a note (trash, metadata) first write what is pending for it.
    this.offs.push(
      addBeforeChange((id) => {
        // The edit session of the note ends with the action, so its `updated` stamp is written now, before the
        // note is trashed, and not by a later blur that would find the note in the trash.
        this.markStamp(id);
        return this.flushNow(id);
      }),
    );
    if (this.primary) {
      const mine = (): Promise<void> => this.takeOver();
      primaryTakeOver = mine;
      const base = (id: string): string | null => this.baseOf(id);
      primaryBase = base;
      this.offs.push(() => {
        if (primaryTakeOver === mine) primaryTakeOver = null;
        if (primaryBase === base) primaryBase = null;
      });
      setSaveNow(() => this.flush()); // an explicit save also ends the edit session
      this.offs.push(() => setSaveNow(null));
    }
    editor.setReadOnly(true);
    this.onStore();
  }

  /** The status of this binding (the app-wide one is `getBindingStatus()` for the primary binding). */
  getStatus(): BindingStatus {
    return this.own;
  }
  /** Called when the status of this binding changed. Returns an unsubscribe function. */
  subscribe(fn: () => void): () => void {
    this.ownListeners.add(fn);
    return () => this.ownListeners.delete(fn);
  }
  /** The note this binding follows may have changed (see `NoteBindingOptions.target`). */
  retarget(): void {
    this.onStore();
  }

  private setStatus(patch: Partial<BindingStatus>): void {
    this.own = { ...this.own, ...patch };
    if (this.primary) {
      status = this.own;
      listeners.forEach((fn) => fn());
    }
    this.ownListeners.forEach((fn) => fn());
  }

  /** Flush what can be flushed and stop. Unwritten text stays in the localStorage mirror. */
  dispose(): void {
    if (this.disposed) return;
    this.markStamp(this.id, true);
    this.disposed = true;
    void this.flushNow();
    this.scheduler.dispose();
    if (this.retry) clearTimeout(this.retry);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.later.forEach((t) => clearTimeout(t));
    this.offs.forEach((f) => f());
    this.claim?.release();
    this.claim = null;
    this.setStatus({ ...initial });
  }

  /** Writes any pending text now and ends the edit session of the open note (save command, tests). */
  flush(): Promise<void> {
    this.markStamp(this.id);
    return this.flushNow();
  }

  /** Writes now, also in the middle of a composition (the text as it is; the mirror holds it too). */
  private flushNow(id?: string): Promise<void> {
    this.urgent++;
    return this.scheduler.flush(id).finally(() => {
      this.urgent--;
    });
  }

  private bindPageEvents(): () => void {
    if (typeof document === "undefined" || typeof window === "undefined") return () => undefined;
    // The page may not come back: the edit session ends now, with the text of a composition in progress as it
    // stands (the editor already holds it), and `updated` follows it.
    const onHide = () => {
      this.markStamp(this.id, true);
      void this.flushNow();
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") onHide();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onHide);
    };
  }

  /** Runs `fn` shortly (one pending timer per key; used while a composition blocks a save or an update). */
  private soon(key: "store" | "prefix" | "save" | "stamp", fn: () => void): void {
    if (this.later.has(key) || this.disposed) return;
    this.later.set(
      key,
      setTimeout(() => {
        this.later.delete(key);
        if (!this.disposed) fn();
      }, COMPOSING_RETRY_MS),
    );
  }

  // ---- selection ----

  private readonly onLive = (): void => {
    const id = this.id;
    const back = id === null ? undefined : handedBack.get(id.toUpperCase());
    if (id !== null && back && !isLiveNote(id)) {
      const { prefix, body } = splitForEditor(back.text);
      if (body === this.editorBody()) {
        this.known.set(id, { rev: back.rev, prefix, body });
        this.stamped.set(id, body);
      }
    }
    // What was typed while the note was live but never reached a live document (its hub did not start, or this
    // window stopped waiting for one) is saved now, not at the next keystroke. Before onStore: a pending save keeps
    // a newer stored text from being loaded over it.
    if (id !== null && !isLiveNote(id)) this.keepUnboundTyping(id);
    this.refreshReadOnly();
    this.onStore();
  };

  /**
   * Text typed into the editor while note `id` was live and the editor was not bound to its document: onEdit
   * ignored it, and no session carries it any more. Saved as this binding's own edit, on the version it was typed
   * on: a newer stored text is merged or kept as a conflict, never overwritten. Only text onEdit dropped
   * (`unbound`), only in the window that holds the note and not as a local guest (a guest's text is its mirror's,
   * guest-mirror.ts). A save already pending for the note is replaced, on the same base, as onEdit would. True when
   * a save was scheduled.
   */
  private keepUnboundTyping(id: string): boolean {
    if (!this.unbound.delete(id)) return false; // asked once: the next dropped edit marks it again
    if (this.applying || this.disposed || id !== this.id || this.editor.hasCollab()) return false;
    if (localGuests.has(id.toUpperCase()) || editLocks().state(id) !== "held") return false;
    const k = this.known.get(id);
    if (!k) return false;
    const body = this.editorBody();
    if (body === k.body && !this.scheduler.hasPending(id)) return false;
    this.parts.set(id, { prefix: k.prefix, body });
    this.scheduler.schedule(id, joinNote(k.prefix, body));
    void this.scheduler.flush(id);
    return true;
  }

  private onStore(): void {
    if (this.disposed) return;
    const sel = this.target();
    if (sel !== this.requested) {
      this.requested = sel;
      void this.select(sel);
      return;
    }
    const id = this.id;
    if (id === null || this.seqBusy) return;
    const entry = getEntry(id);
    if (!entry) {
      // Not in the index (purged elsewhere, or the index is behind). Keep the editor text visible.
      void this.confirmMissing(id);
      return;
    }
    if (this.missing.has(id)) this.unmarkMissing(id); // it exists again (restored by a recovery)
    const k = this.known.get(id);
    if (k && entry.rev !== k.rev && this.writing === 0) void this.reload(id);
    this.refreshReadOnly();
  }

  /** The index alone never declares a note missing: a direct read of the note decides. */
  private async confirmMissing(id: string): Promise<void> {
    if (this.missing.has(id) || this.confirming.has(id)) return;
    this.confirming.add(id);
    try {
      const rec = await readNote(id);
      if (this.disposed) return;
      if (rec === null) {
        if (this.id === id) this.markMissing(id);
      } else {
        await refreshNote(id); // the note exists: the index catches up
        if (this.id === id && this.target() === null && this.primary) await openNote(id); // the store dropped the selection
      }
    } catch (err) {
      console.warn("could not check whether the note exists", err); // not declared missing
    } finally {
      this.confirming.delete(id);
    }
  }

  private markMissing(id: string): void {
    if (this.missing.has(id)) return; // the notice is shown once per note
    this.missing.add(id);
    if (id === this.id) {
      this.setStatus({ missing: "notice" });
      this.refreshReadOnly();
    }
  }

  private unmarkMissing(id: string): void {
    this.missing.delete(id);
    if (id === this.id) this.setStatus({ missing: null });
    if (this.scheduler.hasPending(id)) void this.scheduler.flush(id);
  }

  /**
   * "Save as a new note" for a note that was purged while open: the text becomes a new note, then the pending
   * copy of the purged note is dropped (the text is stored, so nothing is lost).
   */
  async saveMissingAsNote(): Promise<void> {
    const id = this.id;
    if (id === null || !this.missing.has(id) || !isVaultWritable() || this.savingMissing) return;
    if (this.own.missing !== "notice") return; // already saved
    this.savingMissing = true;
    this.setStatus({ resolveFailed: false });
    try {
      const text = this.editor.getValue();
      const { body } = splitForEditor(text);
      await createCopy(getBackend(), body, copyTitle(text));
    } catch (err) {
      console.warn("could not save the text as a new note", err);
      this.setStatus({ resolveFailed: true });
      return; // the text is still in the editor and the mirror
    } finally {
      this.savingMissing = false;
    }
    this.scheduler.discard(id);
    this.setStatus({ missing: "saved" });
  }

  private onSession(): void {
    if (this.disposed) return;
    const writable = isVaultWritable();
    const became = writable && !this.wasWritable;
    this.wasWritable = writable;
    if (became && this.id !== null) void this.resync(this.id);
    else this.refreshReadOnly();
  }

  /** This tab just became writable: what it shows may be older than storage. Re-read before editing. */
  private async resync(id: string): Promise<void> {
    this.syncing = true;
    this.refreshReadOnly();
    try {
      await this.reload(id);
    } catch (err) {
      // Never edit on a text that may be older than storage: hand the lock back and say so.
      console.warn("could not re-read the note", err);
      editLocks().giveUp(id);
      this.setStatus({ takeoverFailed: "load" });
    } finally {
      this.syncing = false;
      this.refreshReadOnly();
    }
  }

  private async select(id: string | null): Promise<void> {
    const seq = ++this.seq;
    this.seqBusy = true;
    try {
      const prev = this.id;
      if (id === null && prev !== null && !getEntry(prev) && this.known.has(prev)) {
        // The open note vanished from storage (purged elsewhere) and the store dropped the selection with it.
        // The editor keeps its text (read-only); the notice offers a new note. Nothing is cleared or dropped.
        this.seqBusy = false;
        void this.confirmMissing(prev);
        this.refreshReadOnly();
        return;
      }
      if (prev !== null) {
        await this.editor.commitComposition();
        this.editor.setReadOnly(true); // nothing can be typed into the old note while we switch
        this.clearIdle();
        this.markStamp(prev);
        await this.flushNow(prev);
        if (seq !== this.seq) return;
      }
      // A live note whose hub was still starting: what was typed meanwhile is not in its document yet, and the
      // session stops carrying it once the editor leaves the note. Taken here, with no await before the status
      // change below (the session cannot also carry it in between), and written before the note's lock is let go.
      const gap = prev !== null && isLiveNote(prev) && this.keepUnboundTyping(prev);
      const previous = this.claim;
      if (id === null) {
        this.claim = null;
        this.lastLock = "none";
        this.show(null, "", "", "none-selected");
        await this.releaseAfter(gap ? prev : null, previous);
        return;
      }
      this.claim = editLocks().claim(id); // before the old one is let go: the same note keeps its lock
      this.setStatus({
        readOnly: "loading",
        takeoverFailed: null,
        id,
        conflict: null,
        copiedAs: null,
        resolveFailed: false,
        missing: this.missing.has(id) ? "notice" : null,
      });
      await this.releaseAfter(gap ? prev : null, previous);
      if (seq !== this.seq) return;
      this.lastLock = await this.claim.ready;
      const rec = await readNote(id);
      if (seq !== this.seq) return;
      if (!rec) {
        this.show(null, "", "", "none-selected");
        return;
      }
      const { prefix, body } = splitForEditor(rec.text);
      const conflict = this.conflicts.get(rec.id);
      const pending = this.parts.get(rec.id);
      const base = this.known.get(rec.id);
      // Text that could not be saved yet (failed write, unresolved conflict) comes back as it was typed.
      let shown = rec.text;
      let shownPrefix = prefix;
      if (conflict) {
        this.known.set(rec.id, { rev: rec.rev, prefix, body });
        shown = conflict.mineText;
        shownPrefix = conflict.minePrefix;
      } else if (this.scheduler.hasPending(rec.id) && pending && base) {
        // Unsaved text on top of the stored metadata. Its base stays the version it was typed on, so if the
        // stored body changed meanwhile the write reports a conflict instead of overwriting it.
        shown = joinNote(prefix, pending.body);
      } else {
        this.known.set(rec.id, { rev: rec.rev, prefix, body });
        this.stamped.set(rec.id, body); // the stored `updated` describes the stored body
      }
      if (!this.stamped.has(rec.id)) this.stamped.set(rec.id, body);
      this.show(rec, shown, shownPrefix, null);
      if (this.scheduler.hasPending(rec.id)) void this.scheduler.flush(rec.id);
    } finally {
      if (seq === this.seq) this.seqBusy = false;
    }
  }

  /** Lets the left note's claim go, after the text taken from it (`flush`) is written. */
  private async releaseAfter(flush: string | null, claim: Claim | null): Promise<void> {
    try {
      if (flush !== null) await this.flushNow(flush);
    } finally {
      claim?.release();
    }
  }

  private show(
    rec: NoteRecord | null,
    text: string,
    prefix: string,
    reason: ReadOnlyReason | null,
  ): void {
    this.id = rec ? rec.id : null;
    if (rec) this.unbound.delete(rec.id); // shown afresh: nothing dropped is in the editor any more
    this.applying = true;
    try {
      const locked = editorPrefix(prefix);
      this.editor.setCodeMode(isCodeText(prefix), codeLanguageOf(prefix));
      this.editor.setValue(text === prefix ? locked : text);
      this.editor.setLockedPrefix(locked);
      this.shownPrefix = locked;
    } finally {
      this.applying = false;
    }
    this.setStatus({
      id: this.id,
      conflict: rec ? (this.conflicts.get(rec.id) ?? null) : null,
      readOnly: reason,
    });
    this.refreshReadOnly(rec ?? undefined, true);
    this.applyReveal();
  }

  /** Puts the caret on the line a view asked for, once that note is the one shown. */
  private applyReveal(): void {
    const id = this.id;
    if (id === null || this.disposed || !this.primary) return;
    const req = takeReveal(id);
    if (!req) return;
    const view = this.editor.getLineView();
    const prefix = splitForEditor(view).prefix.length;
    if (req.range) this.editor.setSelection(prefix + req.range.from, prefix + req.range.to);
    else this.editor.setSelection(lineOffset(view, prefix, req.line));
    this.editor.focus();
  }

  /** The edit lock of the shown note changed hands. */
  private onLock(): void {
    if (this.disposed) return;
    const now: LockState = this.claim?.state() ?? "none";
    const before = this.lastLock;
    this.lastLock = now;
    const id = this.id;
    if (id === null || this.seqBusy) {
      this.refreshReadOnly();
      return;
    }
    if (now === "held" && before !== "held" && before !== "trying") void this.resync(id);
    else {
      if (now === "moved" && before === "held") void this.flushNow(id);
      this.refreshReadOnly();
    }
  }

  /** The lock was taken from this window without a handoff: what it holds unsaved stays pending (rev checks decide). */
  private onLockLost(id: string): void {
    if (this.disposed || id !== this.id) return;
    this.markStamp(id);
    void this.flushNow(id).catch(() => undefined);
  }

  /** Take over editing of the shown note from the window that holds it. */
  async takeOver(): Promise<void> {
    const id = this.id;
    if (id === null || this.disposed) return;
    this.setStatus({ takeoverFailed: null });
    const res = await editLocks().takeOver(id);
    if (!res.ok) this.setStatus({ takeoverFailed: res.reason });
  }

  private computeReadOnly(rec?: NoteRecord): ReadOnlyReason | null {
    const id = this.id;
    if (id === null) return "none-selected";
    if (!isVaultWritable()) return "loading";
    if (this.syncing) return "loading";
    if (this.missing.has(id)) return "missing";
    if (this.conflicts.has(id)) return "conflict";
    const lock = this.claim?.state() ?? "none";
    if (lock === "trying") return "loading";
    // Only the main editor pane is bound to a live note's replica: another editor of it here (a sticker) would type
    // into nothing (no save for a live note), so it is read-only while the note is live.
    if (!this.primary && isLiveNote(id)) return "policy";
    // A guest of the window that shares this note edits through that window's hub (no lock needed).
    const guest = this.primary && localGuests.has(id.toUpperCase());
    if (lock === "elsewhere" && !guest) return "other-window"; // another window edits this note (no second writer)
    if (lock === "moved" && !guest) return "moved";
    const entry = getEntry(id);
    const trashed = rec ? rec.trashedAt !== null : entry ? entry.trashedAt !== null : false;
    if (trashed) return "trashed";
    const fmt = rec ? rec.readOnly !== null : entry ? entry.readOnly : false;
    if (fmt) return "format";
    return null;
  }

  private refreshReadOnly(rec?: NoteRecord, force = false): void {
    // While switching notes the editor stays locked; show() applies the final state.
    if (this.disposed || (this.seqBusy && !force)) return;
    const reason = this.computeReadOnly(rec);
    this.editor.setReadOnly(reason !== null);
    if (reason !== this.own.readOnly) this.setStatus({ readOnly: reason });
  }

  /** The stored text the editor's text of `id` is based on (null: another note is shown, or none known). */
  private baseOf(id: string): string | null {
    if (this.id?.toUpperCase() !== id) return null;
    const k = this.known.get(this.id);
    return k ? joinNote(k.prefix, k.body) : null;
  }

  /** The body currently in the editor. */
  private editorBody(value = this.editor.getValue()): string {
    return value.startsWith(this.shownPrefix)
      ? value.slice(this.shownPrefix.length)
      : splitForEditor(value).body;
  }

  /** The stored text of the open note changed elsewhere. */
  private async reload(id: string): Promise<void> {
    if (id !== this.id || this.scheduler.hasPending(id) || this.conflicts.has(id)) return;
    if (isLiveNote(id)) return; // the live document is newer than anything stored: never put stored text back
    // Never replace text under an IME composition; look again once it is over.
    if (this.editor.isComposing()) {
      this.soon("store", () => this.onStore());
      return;
    }
    const rec = await readNote(id);
    if (!rec || id !== this.id || this.scheduler.hasPending(id) || this.conflicts.has(id)) return;
    if (this.editor.isComposing()) {
      this.soon("store", () => this.onStore());
      return;
    }
    const k = this.known.get(id);
    if (k?.rev === rec.rev) return;
    const { prefix, body } = splitForEditor(rec.text);
    // A body written elsewhere, or a metadata change that set `updated` (pin, colour...), is already described
    // by the stored `updated`: no session of ours has to set it again.
    if (k?.body !== body || updatedRaw(k.prefix) !== updatedRaw(prefix)) this.stamped.set(id, body);
    this.known.set(id, { rev: rec.rev, prefix, body });
    if (body === this.editorBody()) this.adoptPrefix(prefix);
    else if (rec.text !== this.editor.getValue()) this.replaceText(rec.text, prefix);
    this.refreshReadOnly(rec);
  }

  /** Shows the stored metadata of the open note in place; body, selection and undo history stay. */
  private adoptPrefix(prefix: string): void {
    const locked = editorPrefix(prefix);
    if (locked === this.shownPrefix) return;
    if (this.editor.isComposing()) {
      this.soon("prefix", () => this.adoptKnownPrefix());
      return;
    }
    this.applying = true;
    try {
      this.editor.replacePrefix(locked);
      this.editor.setCodeMode(isCodeText(prefix), codeLanguageOf(prefix)); // the `code` key may have been added or removed
      this.shownPrefix = locked;
    } finally {
      this.applying = false;
    }
  }

  private adoptKnownPrefix(): void {
    const id = this.id;
    const k = id === null ? undefined : this.known.get(id);
    if (k && !this.conflicts.has(id!)) this.adoptPrefix(k.prefix);
  }

  /** Replaces the whole text (not a user edit), keeping the caret in the same place relative to the body. */
  private replaceText(text: string, prefix: string): void {
    const base = () => splitForEditor(this.editor.getLineView()).prefix.length;
    const sel = this.editor.getSelection();
    const before = base();
    this.applying = true;
    try {
      const locked = editorPrefix(prefix);
      this.editor.setCodeMode(isCodeText(prefix), codeLanguageOf(prefix));
      this.editor.setValue(text === prefix ? locked : text);
      this.editor.setLockedPrefix(locked);
      this.shownPrefix = locked;
      const after = base();
      const max = this.editor.getLineView().length;
      const at = (p: number) => Math.max(after, Math.min(max, p - before + after));
      this.editor.setSelection(at(sel.from), at(sel.to));
    } finally {
      this.applying = false;
    }
  }

  // ---- saving ----

  private onEdit(value: string): void {
    const id = this.id;
    if (this.applying || id === null || this.disposed) return;
    if (isLiveNote(id)) {
      // The live document's to write. Typed while the editor is not bound to it yet: kept in mind (keepUnboundTyping).
      if (this.editor.hasCollab()) this.unbound.delete(id);
      else this.unbound.add(id);
      return;
    }
    const k = this.known.get(id);
    if (!k) return;
    userEdited.add(id.toUpperCase());
    // What will be written: the stored metadata of the base version + the editor body.
    const body = this.editorBody(value);
    this.parts.set(id, { prefix: k.prefix, body });
    this.scheduler.schedule(id, joinNote(k.prefix, body));
    this.armIdle();
  }

  // ---- edit sessions: the frontmatter `updated` value ----

  /** The body that is (or is about to be) stored for `id`. */
  private latestBody(id: string): string | undefined {
    const p = this.parts.get(id);
    if (p && this.scheduler.hasPending(id)) return p.body;
    return this.known.get(id)?.body;
  }

  /**
   * Ends the edit session of `id`: its next write sets `updated`, if the body differs from the one the stored
   * value describes. A write is scheduled when nothing is pending. Never during a composition (the session then
   * ends at the next flush point after it), unless `now`: the page is hidden or going away, or the editor closes.
   */
  private markStamp(id: string | null, now = false): void {
    if (id === null || this.disposed || !isVaultWritable() || isLiveNote(id)) return;
    if (this.conflicts.has(id) || this.missing.has(id)) return;
    if (id === this.id && !now && this.editor.isComposing()) return;
    const k = this.known.get(id);
    const body = this.latestBody(id);
    if (!k || body === undefined || body === (this.stamped.get(id) ?? body)) return;
    this.stampWanted.add(id);
    if (!this.scheduler.hasPending(id)) this.scheduler.schedule(id, joinNote(k.prefix, body));
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private armIdle(ms = this.idleMs): void {
    this.clearIdle();
    if (this.disposed) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      const id = this.id;
      if (id === null || this.disposed) return;
      if (this.editor.isComposing()) {
        this.armIdle(COMPOSING_RETRY_MS);
        return;
      }
      this.markStamp(id);
      void this.scheduler.flush(id);
    }, ms);
  }

  /** Blur ends the edit session; during a composition it waits for compositionend (unless focus came back). */
  private onFocus(focused: boolean): void {
    const id = this.id;
    if (focused || id === null || this.disposed) return;
    if (this.editor.isComposing()) {
      this.soon("stamp", () => {
        if (!this.editor.hasFocus()) this.onFocus(false);
      });
      return;
    }
    this.markStamp(id);
    void this.scheduler.flush(id);
  }

  /** `prefix` with `updated` set now, when this write ends an edit session whose body changed. */
  private stampFor(id: string, prefix: string, body: string): string {
    if (!this.stampWanted.has(id) || body === this.stamped.get(id)) return prefix;
    return stampPrefix(prefix, nowStamp(this.now)) ?? prefix;
  }

  /** After a successful write of `body` for `id`: the edit session it ended (if any) is done. */
  private stampDone(id: string, body: string, ended: boolean): void {
    if (!ended) return;
    this.stampWanted.delete(id);
    this.stamped.set(id, body);
  }

  private async persist(id: string, text: string): Promise<void> {
    if (this.conflicts.has(id) || this.missing.has(id)) throw new Held();
    // A debounced save waits for an IME composition to end (forcing a commit would break the syllable).
    if (id === this.id && this.urgent === 0 && this.editor.isComposing()) throw new Deferred();
    const k = this.known.get(id);
    if (!k) throw new Error("note was never loaded");
    const mine = this.partsOf(id, text);
    // This write ends an edit session (sets `updated`) unless a composition is in progress: then a later one does.
    // An urgent write (page hidden or going away) ends it anyway, with the composed text as it stands.
    const ends =
      this.stampWanted.has(id) &&
      !(id === this.id && this.urgent === 0 && this.editor.isComposing());
    // The prefix of the base version, even if the text was scheduled on an older one (a merge moved the base).
    const prefix = ends ? this.stampFor(id, k.prefix, mine.body) : k.prefix;
    const out = joinNote(prefix, mine.body);
    if (out === joinNote(k.prefix, k.body) && (ends || getEntry(id)?.rev === k.rev)) {
      // Already stored as it is (an edit session that changed nothing, or a second flush of the same text).
      this.stampDone(id, mine.body, ends);
      return;
    }
    this.writing++;
    try {
      const rev = await saveText(id, out, k.rev);
      this.known.set(id, { rev, prefix, body: mine.body });
      this.stampDone(id, mine.body, ends);
      this.setStatus({ saveFailed: false });
      if (id === this.id) this.adoptPrefix(prefix);
      void requestPersistentStorage(); // asked at the first save, once per browser profile
    } catch (err) {
      if (err instanceof StorageError && err.code === "conflict")
        await this.onConflict(id, out, { prefix: k.prefix, body: mine.body }, ends);
      else if (err instanceof StorageError && err.code === "trashed")
        await this.onTrashed(id, mine);
      else if (err instanceof StorageError && err.code === "not-found") {
        this.markMissing(id); // purged: no retries; the text stays pending in the mirror
        throw new Held();
      } else throw err;
    } finally {
      this.writing--;
    }
  }

  private partsOf(id: string, text: string): Parts {
    const p = this.parts.get(id);
    return p && joinNote(p.prefix, p.body) === text ? p : splitForEditor(text);
  }

  private async onConflict(id: string, text: string, mine: Parts, ends: boolean): Promise<void> {
    const rec = await readNote(id);
    if (!rec) {
      this.markMissing(id); // purged elsewhere: keep the text pending, never drop it
      throw new Held();
    }
    const theirs = splitForEditor(rec.text);
    const base = this.known.get(id)?.body;
    if (theirs.body === base || theirs.body === mine.body) {
      // Only metadata (or nothing) changed elsewhere: put the edit on top of it.
      const prefix = ends ? this.stampFor(id, theirs.prefix, mine.body) : theirs.prefix;
      const merged = joinNote(prefix, mine.body);
      // Stored as it is already (a live session's hub wrote the same text): nothing to write.
      const rev = merged === rec.text ? rec.rev : await saveText(id, merged, rec.rev); // a second conflict throws and is retried
      this.known.set(id, { rev, prefix, body: mine.body });
      this.parts.set(id, { prefix: theirs.prefix, body: mine.body });
      this.stampDone(id, mine.body, ends);
      this.setStatus({ saveFailed: false });
      if (id === this.id) this.adoptPrefix(prefix);
      return;
    }
    const info: ConflictInfo = {
      id,
      mineBody: mine.body,
      mineText: text,
      minePrefix: mine.prefix,
      theirsText: rec.text,
      theirsBody: theirs.body,
      theirsPrefix: theirs.prefix,
      theirsRev: rec.rev,
    };
    this.conflicts.set(id, info);
    if (id === this.id) {
      // The editor shows my text with the prefix it was based on (what the conflict banner describes).
      if (this.editorBody() === mine.body) this.adoptPrefix(mine.prefix);
      this.setStatus({ conflict: info });
      this.refreshReadOnly();
    }
    throw new Held();
  }

  private async onTrashed(id: string, mine: Parts): Promise<void> {
    const rec = await readNote(id);
    // The trashed note already holds this text (only its `updated` stamp was still to be written): no copy.
    if (rec && splitForEditor(rec.text).body === mine.body) return;
    const title = copyTitle(rec?.text ?? joinNote(mine.prefix, mine.body));
    const copy = await createCopy(getBackend(), mine.body, title);
    if (id === this.id) this.setStatus({ copiedAs: copy });
    // The text now lives in the copy; the pending write for the trashed note is complete.
  }

  private onSaveError(id: string, err: unknown): void {
    if (err instanceof Held) return;
    if (err instanceof Deferred) {
      this.soon("save", () => void this.scheduler.flush(id));
      return;
    }
    console.warn("save failed; the text is kept and will be retried", err);
    this.setStatus({ saveFailed: true });
    if (this.retry === null && !this.disposed) {
      this.retry = setTimeout(() => {
        this.retry = null;
        void this.scheduler.flush();
      }, RETRY_MS);
    }
  }

  // ---- conflict resolution ----

  /**
   * "theirs": the stored version stays in the editor and my text becomes a new note.
   * "mine": my text stays (and is saved over the stored one) and the stored version becomes a new note.
   */
  async resolveConflict(keep: "mine" | "theirs"): Promise<void> {
    const c = this.own.conflict;
    if (c?.id !== this.id) return;
    this.setStatus({ resolveFailed: false });
    try {
      const backend = getBackend();
      if (keep === "theirs") await createCopy(backend, c.mineBody, copyTitle(c.mineText));
      else await createCopy(backend, c.theirsBody, copyTitle(c.theirsText));
    } catch (err) {
      console.warn("could not save the other version as a note", err);
      this.setStatus({ resolveFailed: true });
      return; // both versions are still intact
    }
    this.conflicts.delete(c.id);
    const base: Known = { rev: c.theirsRev, prefix: c.theirsPrefix, body: c.theirsBody };
    this.known.set(c.id, base);
    if (keep === "theirs") {
      this.parts.set(c.id, { prefix: base.prefix, body: base.body });
      this.replaceText(c.theirsText, base.prefix);
      this.stamped.set(c.id, base.body); // the stored version stays, with its own `updated`
      // Replace the pending text by the stored one (a no-op write that clears the mirror).
      this.scheduler.schedule(c.id, c.theirsText);
    } else {
      this.parts.set(c.id, { prefix: base.prefix, body: c.mineBody });
      this.replaceText(joinNote(base.prefix, c.mineBody), base.prefix);
      this.scheduler.schedule(c.id, joinNote(base.prefix, c.mineBody));
    }
    this.setStatus({ conflict: null });
    this.refreshReadOnly();
    this.markStamp(c.id); // keeping my version ends its edit session
    void this.scheduler.flush(c.id);
  }
}
