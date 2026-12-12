// The CRDT side of sharing a note between the windows of this device (docs/SYNC.md "Local windows"). Loaded only
// when a second window shows a note while the option is on: a note in one window never loads it.
//
// The window that holds the note's edit lock is its host: it runs the note's hub (the file's only writer) and binds
// its own editor to an in-process replica, as the host of a live share does. Every other window showing the note is a
// local guest: its replica lives in memory only and is bound to its editor; it never writes the note.
import { CONFLICT_COPY_TITLE_PREFIX, StorageError, copyTitle, ulid } from "@postapad/core";
import {
  IndexedDbYDocStore,
  ORIGIN,
  materialize,
  openNoteHub,
  readLineage,
  splitPrefix,
  type IdbFactoryLike,
  type Identity,
  type YDocStore,
} from "@postapad/sync";
import * as Y from "yjs";
import { WRITER_ID } from "../storage/writer-liveness";
import { pendingKey, type PendingStorage } from "../storage/save-scheduler";
import { GuestMirror } from "./guest-mirror";
import { t } from "../i18n";
import { getBackend, getEntry, readNote, saveText, subscribeNotes } from "../notes/store";
import { createCopy } from "../notes/recovery";
import { activeProfileId } from "../profiles/active";
import { showToast } from "../shell/toast";
import { getBindingStatus, setLiveNote, setLocalGuest, subscribeBinding } from "../editor/binding";
import { getActiveEditor } from "../editor/commands";
import { saveNow } from "../editor/save-now";
import { joinNote, splitForEditor } from "../editor/note-split";
import { editLocks } from "../windows/edit-lock-page";
import type { EditorAdapter } from "../editor/adapter";
import type { CollabSession } from "../editor/collab/types";
import { deviceIdentity } from "../share/identity";
import { defaultDeviceName } from "../share/pairing/default-name";
import {
  GuestReplica,
  HostSession,
  carryText,
  connectLocal,
  withCarriedState,
  newPeerId,
  type CollabChannel,
  type CollabLink,
  type ReplicaSink,
  type ReplicaView,
} from "./session";

function pendingStorage(): PendingStorage | null {
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

let ydocs: YDocStore | null = null;
function ydocStore(): YDocStore {
  ydocs ??= new IndexedDbYDocStore(indexedDB as unknown as IdbFactoryLike);
  return ydocs;
}

let me: Identity | null = null;
/** Every window of this device edits as this device (one author). */
async function myIdentity(): Promise<Identity> {
  if (me) return me;
  const id = await deviceIdentity()
    .load()
    .catch(() => null);
  me = { deviceId: id?.deviceId ?? "this-device", name: defaultDeviceName() };
  return me;
}

/** Text that could not go into the note (an outside change overlapping it): a `Conflict:` copy, never dropped. */
async function keepAsConflict(text: string): Promise<boolean> {
  try {
    await createCopy(
      getBackend(),
      splitPrefix(text).body,
      copyTitle(text, CONFLICT_COPY_TITLE_PREFIX),
    );
    showToast(
      t(
        "collab.live.conflictSaved",
        "Some of your changes couldn't go into the shared note. They are kept as a Conflict: note.",
      ),
    );
    return true;
  } catch (e) {
    console.warn("shared windows: could not keep a conflict copy", e);
    showToast(t("collab.live.conflictFailed", "Your changes could not be kept as a copy."));
    return false;
  }
}

const shownNote = (): string | null => {
  const st = getBindingStatus();
  return st.readOnly === "loading" || st.readOnly === "none-selected" ? null : st.id;
};

/** The body of the note an editor shows (its locked prefix left out). */
const editorBodyOf = (ed: EditorAdapter): string => splitForEditor(ed.getValue()).body;

/**
 * Binds this window's editor to `replica` while it shows the note (its own undo; remote changes wait for IME).
 *
 * `base`: the note text this window's own text is based on (the file the hub opened, or what a guest taking over
 * carried into it); null = the editor's text now. The window stopped saving the note on its own before the replica
 * was ready, and binding shows the replica's text in the editor: what was typed in between (the editor's body, if
 * it is no longer `base`'s) first goes into the replica as an edit of this window, merged by lines like a carried
 * text, so no keystroke typed while sharing starts is dropped. Only for the editor that showed the note from the start
 * and kept showing it; an overlap with what the hub has is kept as a `Conflict:` copy.
 */
function followEditor(noteId: string, replica: GuestReplica, base: string | null): () => void {
  let bound: EditorAdapter | null = null;
  let session: CollabSession | null = null;
  let seq = 0;
  const first = shownNote()?.toUpperCase() === noteId ? getActiveEditor() : null;
  let carry: { ed: EditorAdapter; base: string } | null = first
    ? {
        ed: first,
        base: base ?? joinNote(splitForEditor(first.getValue()).prefix, editorBodyOf(first)),
      }
    : null;
  /** Puts what `ed` typed since `carry.base` into `doc` before the editor is bound to it (once). */
  const carryTyped = (ed: EditorAdapter, doc: Y.Doc): void => {
    const c = carry;
    carry = null;
    if (c?.ed !== ed) return;
    const { prefix, body } = splitForEditor(c.base);
    const now = editorBodyOf(ed);
    if (now === body) return;
    const typed = joinNote(prefix, now);
    if (!carryText(doc, c.base, typed)) void keepAsConflict(typed);
  };
  const unbind = (): void => {
    replica.setView(null);
    const s = session;
    session = null;
    s?.detach();
  };
  const sync = (): void => {
    const ed = getActiveEditor();
    const want = shownNote()?.toUpperCase() === noteId ? ed : null;
    if (want === bound) return;
    const mine = ++seq;
    unbind();
    bound = want;
    // Another editor, or the note left and shown again: its text is the binding's, not typed meanwhile.
    if (!want || want !== carry?.ed) carry = null;
    if (!want) return;
    void import("../editor/collab/binding").then(({ collabBinder }) => {
      if (mine !== seq) return;
      const view: ReplicaView = {
        bind: (doc: Y.Doc): ReplicaSink => {
          carryTyped(want, doc);
          session?.detach();
          const s = want.attachCollab(collabBinder(doc, { access: "edit" }));
          session = s;
          return { receive: (u) => s.receive(u), defer: (fn) => s.defer(fn) };
        },
      };
      replica.setView(view);
    });
  };
  const off = subscribeBinding(sync);
  sync();
  return () => {
    off();
    seq++;
    unbind();
    bound = null;
  };
}

export interface LocalHostHandle {
  readonly epoch: number;
  /** A guest window joins (or joins again): frames to it go over `link`. */
  addGuest(window: string, link: CollabLink): void;
  /** A frame from a guest window. */
  receive(window: string, channel: CollabChannel, frame: Uint8Array): void;
  removeGuest(window: string): void;
  guests(): number;
  /** Resolves once everything received so far is in the file (true) or could not be stored (false). */
  settle(): Promise<boolean>;
  /** Ends the hub (after its writes); this window's editor goes back to saving on its own. */
  stop(): Promise<void>;
}

export interface LocalGuestHandle {
  /** Joins the host window over `link` (again after a host change or a gap). */
  join(link: CollabLink): void;
  /** The host went away: local changes stay in the replica and go out on the next join. */
  leave(): void;
  handle(channel: CollabChannel, frame: Uint8Array): void;
  /** This window now holds the note's lock: it runs the hub, with its replica (and editor) as the host's own. */
  promote(epoch: number): Promise<LocalHostHandle>;
  close(): Promise<void>;
}

/** What a guest that takes over hosting brings: its replica, read at the start and once more as its editor moves. */
interface Carry {
  /** The replica's state, text, fallback base and lineage now (before the hub opens). */
  state(): { update: Uint8Array; text: string; base: string; lineage: string | null };
  text(): string;
  /** The editor leaves the replica. */
  release(): void;
}

/** Runs the note's hub in this window (it holds the edit lock). `carry`: a guest's replica that becomes the host's. */
export async function startHost(
  noteId: string,
  epoch: number,
  carry?: Carry,
): Promise<LocalHostHandle> {
  const id = noteId.toUpperCase();
  const self = await myIdentity();
  setLiveNote(id, true);
  let started = false;
  try {
    await saveNow(); // what this window's editor still held is stored before the hub reads the file
    const rec = await readNote(id);
    if (!rec) throw new Error("note not found");
    const hubId = activeProfileId();
    const store = ydocStore();
    // A guest taking over: the hub opens with the replica's state merged into the stored one (same lineage), so the
    // changes the window that hosted before never persisted are the hub's own, not text from outside.
    const snap = carry?.state();
    const hub = await openNoteHub({
      store: snap ? withCarriedState(store, snap.update) : store,
      hubId,
      noteId: rec.id,
      file: rec.text,
      newLineageId: () => ulid(),
      hub: { host: self },
      keepCopy: keepAsConflict,
    });
    let rev = rec.rev;
    /** The text of `rev` (what the hub last wrote, or the file it started from). */
    let storedText = rec.text;
    let writes = 0;
    let failed = false;
    const host = new HostSession({
      hub,
      hubId,
      store,
      write: async (text) => {
        writes++;
        try {
          rev = await saveText(rec.id, text, rev);
          storedText = text;
          failed = false;
          return { ok: true };
        } catch (e) {
          if (!(e instanceof StorageError) || e.code !== "conflict") {
            failed = true;
            throw e;
          }
          const cur = await readNote(rec.id);
          if (!cur) throw e;
          rev = cur.rev;
          return { ok: false, file: cur.text };
        } finally {
          writes--;
        }
      },
      conflict: keepAsConflict,
      onError: (e) => console.warn("shared windows: the note could not be stored yet", e),
    });
    if (hub.unwritten()) void host.settle();
    const own = await GuestReplica.open({
      noteId: rec.id,
      hub: hubId,
      store: null,
      events: { conflict: (text) => void keepAsConflict(text) },
    });
    // A guest that takes over hosting: its text is read again in the same step as its editor moves to the new
    // replica, so nothing typed falls in between. What it typed since the snapshot the hub opened with (all of it
    // when the hub could not take that state) goes in as an edit of this window: written by the hub like typing,
    // never taken as the file's text.
    const carried = carry?.text();
    carry?.release();
    const disconnectOwn = connectLocal(host, own, self, "owner");
    const unfollow = followEditor(id, own, carried ?? rec.text);
    if (carried !== undefined && snap) {
      // The hub took the replica's state: only what was typed since goes in. Else the offline fallback, from the
      // replica's last caught-up text (a newer outside change in the hub is merged, never overwritten).
      const base =
        snap.lineage !== null && snap.lineage === hub.lineage.lineage ? snap.text : snap.base;
      if (!own.isLive() || !carryText(own.ydoc, base, carried)) await keepAsConflict(carried);
    }
    const peers = new Map<string, number>();
    // The note changed outside the hub (a folder watcher, a sync tool): the hub takes it in, or starts over.
    let checking = false;
    const external = async (): Promise<void> => {
      if (checking) return;
      checking = true;
      try {
        for (let tries = 0; tries < 2; tries++) {
          const e = getEntry(rec.id);
          if (!e || e.rev === rev || writes > 0) return;
          const cur = await readNote(rec.id);
          if (!cur || cur.rev === rev || writes > 0) return;
          if (host.externalChange(cur.text, () => ulid()) !== "flush-first") {
            rev = cur.rev;
            storedText = cur.text;
            return;
          }
          await host.settle();
        }
      } finally {
        checking = false;
      }
    };
    const offNotes = subscribeNotes(() => void external());
    started = true;
    let stopped = false;
    return {
      epoch,
      addGuest(window, link) {
        const old = peers.get(window);
        if (old !== undefined) host.disconnect(old);
        const peer = newPeerId();
        peers.set(window, peer);
        // Another window of this device: an editor like the host's own, not rate limited.
        host.connect(peer, self, "editor", link, true);
      },
      receive(window, channel, frame) {
        const peer = peers.get(window);
        if (peer !== undefined) host.receive(peer, channel, frame);
      },
      removeGuest(window) {
        const peer = peers.get(window);
        if (peer === undefined) return;
        peers.delete(window);
        host.disconnect(peer);
      },
      guests: () => peers.size,
      async settle() {
        await host.settle();
        return !failed;
      },
      async stop() {
        if (stopped) return;
        stopped = true;
        offNotes();
        for (const peer of peers.values()) host.disconnect(peer);
        peers.clear();
        try {
          // The editor stays bound while the hub writes, so what is typed meanwhile still goes in; written again
          // until the file holds the editor's text.
          for (let n = 0; n < 50 && own.text() !== storedText; n++) await host.settle();
        } finally {
          // One synchronous step (no keystroke can come in between): the editor leaves the replica and the
          // binding takes the file's rev for the text it shows, so its next save builds on it and nothing is reloaded
          // under the caret.
          unfollow();
          disconnectOwn();
          setLiveNote(id, false, own.text() === storedText ? { rev, text: storedText } : undefined);
        }
        await host.stop().catch((e: unknown) => {
          console.warn("shared windows: the hub could not finish", e);
        });
        await own.close();
      },
    };
  } finally {
    if (!started) setLiveNote(id, false);
  }
}

/**
 * A guest's text that no host confirmed: written in place only while no other window edits the note and the stored
 * note is still the version it was typed on; already stored: nothing to do; otherwise kept as a `Conflict:` copy.
 */
async function storeUnconfirmed(id: string, text: string, base: string | undefined): Promise<void> {
  const r = await editLocks().whileEditable(
    id,
    async () => {
      const rec = await readNote(id);
      if (!rec) return false;
      if (splitPrefix(rec.text).body === splitPrefix(text).body) return true;
      if (base === undefined || rec.rev !== base) return false;
      await saveText(id, text, base);
      return true;
    },
    { quiet: true }, // never brings the window that edits the note to the front
  );
  if (r.ok && r.value) return;
  if (!r.ok) {
    // Another window edits the note: never written under it; nothing to keep if its file has this text already.
    const rec = await readNote(id);
    if (rec && splitPrefix(rec.text).body === splitPrefix(text).body) return;
  }
  if (!(await keepAsConflict(text))) throw new Error("could not keep the text");
}

/**
 * Shows the note as a guest of the window that hosts it. What it types is mirrored until the host confirmed it is
 * stored (`flush`, guest-mirror.ts).
 */
export async function startGuest(
  noteId: string,
  flush: () => Promise<boolean>,
): Promise<LocalGuestHandle> {
  const id = noteId.toUpperCase();
  setLiveNote(id, true); // the host's hub is the only writer; this window saves nothing of the note
  const box: { mirror: GuestMirror | null } = { mirror: null };
  const replica = await GuestReplica.open({
    noteId: id,
    hub: activeProfileId(),
    store: null, // in memory only: the stored hub state of this device belongs to the host
    events: {
      conflict: (text) => void keepAsConflict(text),
      state: (s) => {
        if (s !== "live") return;
        setLocalGuest(id, true);
        watchDoc();
        box.mirror?.resume();
      },
    },
  });
  const mirror = new GuestMirror({
    storage: pendingStorage(),
    key: pendingKey(id, WRITER_ID),
    text: () => materialize(replica.shown().doc), // the shown text, also while joining afresh
    base: () => getEntry(id)?.rev,
    live: () => replica.isLive(),
    flush,
  });
  box.mirror = mirror;
  // Local changes of the replica (a carried-over replica is a new document: watched again on the next join).
  let watched: Y.Doc | null = null;
  const onUpdate = (_u: Uint8Array, origin: unknown): void => {
    if (origin !== ORIGIN.remote) mirror.changed();
  };
  function watchDoc(): void {
    const doc = replica.ydoc;
    if (doc === watched) return;
    watched?.off("update", onUpdate);
    watched = doc;
    doc.on("update", onUpdate);
  }
  watchDoc();
  let unfollow: (() => void) | null = followEditor(id, replica, null);
  let closed = false;
  const unwatch = (): void => {
    watched?.off("update", onUpdate);
    watched = null;
  };
  return {
    join(link) {
      replica.detachLink();
      replica.attach(link);
    },
    leave() {
      replica.detachLink();
    },
    handle(channel, frame) {
      replica.handle(channel, frame);
    },
    async promote(epoch) {
      replica.detachLink();
      closed = true;
      unwatch();
      const h = await startHost(id, epoch, {
        // The document the editor shows: while the replica joins afresh (refused, lineage changed) the old one, never
        // the new one that is still empty.
        state: () => {
          const { doc, base } = replica.shown();
          return {
            update: Y.encodeStateAsUpdate(doc),
            text: materialize(doc),
            base,
            lineage: readLineage(doc)?.lineage ?? null,
          };
        },
        text: () => materialize(replica.shown().doc),
        release: () => {
          unfollow?.();
          unfollow = null;
          void replica.close();
        },
      });
      setLocalGuest(id, false); // holds the lock now
      // The text (with whatever the old host never received) is in the new hub: once that is in the file the mirror
      // entry is not needed any more.
      if (await h.settle()) mirror.stored();
      mirror.close();
      return h;
    },
    async close() {
      if (closed) return;
      closed = true;
      unwatch();
      // Text no host confirmed (it went away while this window left): stored now, never left in this page's own
      // mirror entry, which this page's next normal save of the note would replace.
      if (!(await mirror.confirm()))
        await mirror.settleNow((text, base) => storeUnconfirmed(id, text, base));
      mirror.close();
      unfollow?.();
      unfollow = null;
      await replica.close();
      setLocalGuest(id, false);
      setLiveNote(id, false);
    },
  };
}
