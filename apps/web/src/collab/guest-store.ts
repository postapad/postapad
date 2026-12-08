// A guest's copy of a live note (docs/SYNC.md sections 7.4 and 9): the replica, its lineage and the fallback base,
// kept per `[hub, noteId]` in the device-local CRDT cache (`postapad-ydocs`, never inside the vault). It lets a guest
// keep editing while the link is down and carry its changes into the next join, and survives a reload.
//
// Writes are coalesced and strictly ordered: one write at a time, always the newest state, so a slow store can only
// make the cache older, never put an older state over a newer one. DOM-free; the browser passes the
// IndexedDB-backed store, tests a memory store.
import * as Y from "yjs";
import { ORIGIN, newNoteDoc, type LineageInfo, type YDocStore } from "@postapad/sync";

/** What a guest keeps of one note. */
export interface GuestSnapshot extends LineageInfo {
  readonly hub: string;
  /** The replica; encoded when the write runs (the newest state then). */
  readonly doc: Y.Doc;
  /** Materialized text at the last point the guest knew the hub had all of it (the fallback base). */
  readonly base: string;
}

export interface LoadedGuest {
  readonly doc: Y.Doc;
  readonly info: LineageInfo;
  readonly base: string;
}

export class GuestStore {
  /** Newest snapshot per key that is not written yet. */
  private readonly pending = new Map<string, GuestSnapshot>();
  private chain: Promise<void> = Promise.resolve();
  private scheduled = false;

  constructor(
    private readonly store: YDocStore,
    private readonly onError: (e: unknown) => void = () => undefined,
    private readonly newDoc: () => Y.Doc = () => newNoteDoc(),
  ) {}

  /** The stored replica of `noteId` from `hub`, or null (none, or unreadable: a damaged cache costs a fresh join). */
  async load(hub: string, noteId: string): Promise<LoadedGuest | null> {
    let rec;
    try {
      rec = await this.store.get(hub, noteId);
    } catch (e) {
      this.onError(e);
      return null;
    }
    if (!rec) return null;
    const doc = this.newDoc();
    try {
      Y.applyUpdate(doc, rec.update, ORIGIN.remote);
    } catch {
      doc.destroy();
      return null;
    }
    return {
      doc,
      info: { noteId: rec.noteId, lineage: rec.lineage, epoch: rec.epoch },
      base: rec.base,
    };
  }

  /** Keep `s` (replacing an unwritten older snapshot of the same note). */
  save(s: GuestSnapshot): void {
    this.pending.set(JSON.stringify([s.hub, s.noteId]), s);
    if (this.scheduled) return;
    this.scheduled = true;
    this.chain = this.chain.then(() => this.writeAll());
  }

  /** Resolves once everything saved so far is written. */
  async flush(): Promise<void> {
    await this.chain;
  }

  /** Forget the stored replica (the user left the note for good). */
  async forget(hub: string, noteId: string): Promise<void> {
    this.pending.delete(JSON.stringify([hub, noteId]));
    await this.chain;
    await this.store.delete(hub, noteId);
  }

  private async writeAll(): Promise<void> {
    this.scheduled = false;
    const batch = [...this.pending.values()];
    this.pending.clear();
    for (const s of batch) {
      try {
        await this.store.put({
          hub: s.hub,
          noteId: s.noteId,
          lineage: s.lineage,
          epoch: s.epoch,
          update: Y.encodeStateAsUpdate(s.doc),
          base: s.base,
        });
      } catch (e) {
        this.onError(e); // the replica still holds it; the next change writes again
      }
    }
  }
}
