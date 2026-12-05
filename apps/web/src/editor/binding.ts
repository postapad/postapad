// Binds the editor to the selected stored note.
//
// * The editor holds the full stored text, but the BOM and frontmatter (the "prefix") are protected with
//   setLockedPrefix: no edit can touch them, so typing cannot corrupt metadata, and the saved text is exactly the
//   editor text (byte-exact, CRLF and Korean included). Metadata changes only go through store actions; when one
//   lands while the note is open, the new prefix is adopted (no dialog, the body is untouched).
// * Edits go through the SaveScheduler (500 ms debounce, synchronous localStorage mirror, flush on
//   visibilitychange/pagehide). A save never starts in the middle of an IME composition.
// * Every write names the rev it is based on. On a conflict the stored version is re-read: if only the frontmatter
//   (or nothing) changed elsewhere the edit is applied on top of it; otherwise the editor stops and the user
//   chooses which version stays here. The other one is saved as a new note, so no version is dropped.
import { StorageError, type NoteRecord } from "@postapad/core";
import { requestPersistentStorage } from "../pwa/offline";
import { copyTitle, createCopy } from "../notes/recovery";
import { isVaultWritable, subscribeSession } from "../notes/session";
import {
  getBackend,
  getEntry,
  readNote,
  saveText,
  selectedId,
  subscribeNotes,
} from "../notes/store";
import { SaveScheduler } from "../storage/save-scheduler";
import type { EditorAdapter } from "./adapter";
import { splitForEditor } from "./note-split";

export type ReadOnlyReason =
  "none-selected" | "loading" | "trashed" | "format" | "other-tab" | "conflict";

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
}

const initial: BindingStatus = {
  id: null,
  readOnly: "none-selected",
  conflict: null,
  saveFailed: false,
  copiedAs: null,
  resolveFailed: false,
};
let status: BindingStatus = initial;
const listeners = new Set<() => void>();
function setStatus(patch: Partial<BindingStatus>): void {
  status = { ...status, ...patch };
  listeners.forEach((fn) => fn());
}
export const getBindingStatus = (): BindingStatus => status;
export function subscribeBinding(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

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

export class NoteBinding {
  private id: string | null = null;
  /** Last requested selection (undefined: nothing requested yet). */
  private requested: string | null | undefined;
  private seq = 0;
  private applying = false;
  private writing = 0;
  private readonly known = new Map<string, Known>();
  private readonly parts = new Map<string, Parts>();
  private readonly conflicts = new Map<string, ConflictInfo>();
  private retry: ReturnType<typeof setTimeout> | null = null;
  private readonly offs: Array<() => void> = [];
  private readonly scheduler: SaveScheduler;
  private disposed = false;

  constructor(private readonly editor: EditorAdapter) {
    this.scheduler = new SaveScheduler({
      write: (id, text) => this.persist(id, text),
      onError: (_id, err) => this.onSaveError(err),
    });
    this.offs.push(this.scheduler.bindPageEvents());
    this.offs.push(editor.onChange((value) => this.onEdit(value)));
    this.offs.push(subscribeNotes(() => this.onStore()));
    this.offs.push(subscribeSession(() => this.refreshReadOnly()));
    editor.setReadOnly(true);
    this.onStore();
  }

  /** Flush what can be flushed and stop. Unwritten text stays in the localStorage mirror. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    void this.scheduler.flush();
    this.scheduler.dispose();
    if (this.retry) clearTimeout(this.retry);
    this.offs.forEach((f) => f());
    setStatus({ ...initial });
  }

  /** Writes any pending text now (menus that leave the page, tests). */
  flush(): Promise<void> {
    return this.scheduler.flush();
  }

  // ---- selection ----

  private onStore(): void {
    if (this.disposed) return;
    const sel = selectedId();
    if (sel !== this.requested) {
      this.requested = sel;
      void this.select(sel);
      return;
    }
    const id = this.id;
    if (id === null || this.seqBusy) return;
    const entry = getEntry(id);
    if (!entry) {
      // Gone from the index (purged elsewhere). Keep the editor text visible, read-only; nothing is lost.
      return;
    }
    const k = this.known.get(id);
    if (k && entry.rev !== k.rev && this.writing === 0) void this.reload(id);
    this.refreshReadOnly();
  }

  private seqBusy = false;

  private async select(id: string | null): Promise<void> {
    const seq = ++this.seq;
    this.seqBusy = true;
    try {
      const prev = this.id;
      if (prev !== null) {
        await this.editor.commitComposition();
        this.editor.setReadOnly(true); // nothing can be typed into the old note while we switch
        await this.scheduler.flush(prev);
        if (seq !== this.seq) return;
      }
      if (id === null) return this.show(null, "", "", "none-selected");
      setStatus({ readOnly: "loading", id, conflict: null, copiedAs: null, resolveFailed: false });
      const rec = await readNote(id);
      if (seq !== this.seq) return;
      if (!rec) return this.show(null, "", "", "none-selected");
      const { prefix, body } = splitForEditor(rec.text);
      this.known.set(rec.id, { rev: rec.rev, prefix, body });
      const conflict = this.conflicts.get(rec.id);
      const pending = this.parts.get(rec.id);
      // Text that could not be saved yet (failed write, unresolved conflict) comes back as it was typed.
      let shown = rec.text;
      let shownPrefix = prefix;
      if (conflict) {
        shown = conflict.mineText;
        shownPrefix = conflict.minePrefix;
      } else if (this.scheduler.hasPending(rec.id) && pending) {
        shown = prefix + pending.body; // unsaved text on top of the stored metadata
        if (shown !== pending.prefix + pending.body) this.scheduler.schedule(rec.id, shown);
        this.parts.set(rec.id, { prefix, body: pending.body });
      }
      this.show(rec, shown, shownPrefix, null);
    } finally {
      if (seq === this.seq) this.seqBusy = false;
    }
  }

  private show(
    rec: NoteRecord | null,
    text: string,
    prefix: string,
    reason: ReadOnlyReason | null,
  ): void {
    this.id = rec ? rec.id : null;
    this.applying = true;
    try {
      this.editor.setValue(text);
      this.editor.setLockedPrefix(prefix);
    } finally {
      this.applying = false;
    }
    setStatus({
      id: this.id,
      conflict: rec ? (this.conflicts.get(rec.id) ?? null) : null,
      readOnly: reason,
    });
    this.refreshReadOnly(rec ?? undefined, true);
  }

  private computeReadOnly(rec?: NoteRecord): ReadOnlyReason | null {
    const id = this.id;
    if (id === null) return "none-selected";
    if (!isVaultWritable()) return "other-tab";
    if (this.conflicts.has(id)) return "conflict";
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
    if (reason !== status.readOnly) setStatus({ readOnly: reason });
  }

  /** The stored text of the open note changed elsewhere. */
  private async reload(id: string): Promise<void> {
    await this.editor.commitComposition();
    if (id !== this.id || this.scheduler.hasPending(id) || this.conflicts.has(id)) return;
    const rec = await readNote(id);
    if (!rec || id !== this.id || this.scheduler.hasPending(id)) return;
    const k = this.known.get(id);
    if (k && k.rev === rec.rev) return;
    const { prefix, body } = splitForEditor(rec.text);
    this.known.set(id, { rev: rec.rev, prefix, body });
    if (rec.text !== this.editor.getValue()) this.replaceText(rec.text, prefix);
    this.refreshReadOnly(rec);
  }

  /** Replaces the whole text (not a user edit), keeping the caret in the same place relative to the body. */
  private replaceText(text: string, prefix: string): void {
    const base = () => splitForEditor(this.editor.getLineView()).prefix.length;
    const sel = this.editor.getSelection();
    const before = base();
    this.applying = true;
    try {
      this.editor.setValue(text);
      this.editor.setLockedPrefix(prefix);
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
    const k = this.known.get(id);
    if (!k) return;
    const body = value.startsWith(k.prefix)
      ? value.slice(k.prefix.length)
      : splitForEditor(value).body;
    this.parts.set(id, { prefix: k.prefix, body });
    this.scheduler.schedule(id, value);
  }

  private async persist(id: string, text: string): Promise<void> {
    if (this.conflicts.has(id)) throw new Held();
    // Never save in the middle of an IME composition.
    if (id === this.id) await this.editor.commitComposition();
    const k = this.known.get(id);
    if (!k) throw new Error("note was never loaded");
    const mine = this.partsOf(id, text);
    this.writing++;
    try {
      const rev = await saveText(id, text, k.rev);
      this.known.set(id, { rev, prefix: mine.prefix, body: mine.body });
      setStatus({ saveFailed: false });
      void requestPersistentStorage(); // asked at the first save, once per browser profile
    } catch (err) {
      if (err instanceof StorageError && err.code === "conflict")
        await this.onConflict(id, text, mine);
      else if (err instanceof StorageError && err.code === "trashed")
        await this.onTrashed(id, mine);
      else throw err;
    } finally {
      this.writing--;
    }
  }

  private partsOf(id: string, text: string): Parts {
    const p = this.parts.get(id);
    return p && p.prefix + p.body === text ? p : splitForEditor(text);
  }

  private async onConflict(id: string, text: string, mine: Parts): Promise<void> {
    const rec = await readNote(id);
    if (!rec) throw new Held(); // purged elsewhere: keep the text pending, never drop it
    const theirs = splitForEditor(rec.text);
    const base = this.known.get(id)?.body;
    if (theirs.body === base || theirs.body === mine.body) {
      // Only metadata (or nothing) changed elsewhere: put the edit on top of it.
      const merged = theirs.prefix + mine.body;
      const rev = await saveText(id, merged, rec.rev); // a second conflict throws and is retried
      this.known.set(id, { rev, prefix: theirs.prefix, body: mine.body });
      this.parts.set(id, { prefix: theirs.prefix, body: mine.body });
      setStatus({ saveFailed: false });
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
      setStatus({ conflict: info });
      this.refreshReadOnly();
    }
    throw new Held();
  }

  private async onTrashed(id: string, mine: Parts): Promise<void> {
    const rec = await readNote(id);
    const title = copyTitle(rec?.text ?? mine.prefix + mine.body);
    const copy = await createCopy(getBackend(), mine.body, title);
    if (id === this.id) setStatus({ copiedAs: copy });
    // The text now lives in the copy; the pending write for the trashed note is complete.
  }

  private onSaveError(err: unknown): void {
    if (err instanceof Held) return;
    console.warn("save failed; the text is kept and will be retried", err);
    setStatus({ saveFailed: true });
    if (this.retry === null && !this.disposed) {
      this.retry = setTimeout(() => {
        this.retry = null;
        void this.scheduler.flush();
      }, 5000);
    }
  }

  // ---- conflict resolution ----

  /**
   * "theirs": the stored version stays in the editor and my text becomes a new note.
   * "mine": my text stays (and is saved over the stored one) and the stored version becomes a new note.
   */
  async resolveConflict(keep: "mine" | "theirs"): Promise<void> {
    const c = status.conflict;
    if (!c || c.id !== this.id) return;
    setStatus({ resolveFailed: false });
    try {
      const backend = getBackend();
      if (keep === "theirs") await createCopy(backend, c.mineBody, copyTitle(c.mineText));
      else await createCopy(backend, c.theirsBody, copyTitle(c.theirsText));
    } catch (err) {
      console.warn("could not save the other version as a note", err);
      setStatus({ resolveFailed: true });
      return; // both versions are still intact
    }
    this.conflicts.delete(c.id);
    const base: Known = { rev: c.theirsRev, prefix: c.theirsPrefix, body: c.theirsBody };
    this.known.set(c.id, base);
    if (keep === "theirs") {
      this.parts.set(c.id, { prefix: base.prefix, body: base.body });
      this.replaceText(c.theirsText, base.prefix);
      // Replace the pending text by the stored one (a no-op write that clears the mirror).
      this.scheduler.schedule(c.id, c.theirsText);
    } else {
      this.parts.set(c.id, { prefix: base.prefix, body: c.mineBody });
      this.replaceText(base.prefix + c.mineBody, base.prefix);
      this.scheduler.schedule(c.id, base.prefix + c.mineBody);
    }
    setStatus({ conflict: null });
    this.refreshReadOnly();
    void this.scheduler.flush(c.id);
  }
}
