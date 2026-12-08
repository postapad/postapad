// Test-only hook, compiled in only when the build sets VITE_E2E=1 (browser tests). It stands in for the editor,
// which will call saveText itself: it replaces a note's body and keeps the frontmatter bytes as they are.
import {
  StorageError,
  createNoteText,
  formatDateTime,
  parseNote,
  ulid,
  updateMetadata,
  type VaultFileName,
} from "@postapad/core";
import { addUnmergedForTests } from "../labels/store";
import { editLocks } from "../windows/edit-lock-page";
import {
  allEntries,
  canWrite,
  getBackend,
  getNotesState,
  getText,
  saveText,
  setPinned,
  startNotes,
} from "./store";

/**
 * Writes as another tab would. A writable tab goes through the store so its list and editor see the change; a
 * read-only tab (which the store's write guard refuses) writes straight to storage.
 */
async function rawWrite(id: string, text: string, rev: string): Promise<void> {
  if (canWrite()) await saveText(id, text, rev);
  else await getBackend().write(id, text, { expectedRev: rev });
}

const blobReads: string[] = [];
let recording = false;

export interface PostapadTestHook {
  setBody(id: string, body: string): Promise<void>;
  /** Replaces a note's whole stored text, frontmatter included (as another writer would). */
  setText(id: string, text: string): Promise<void>;
  ids(): string[];
  /** Stores a note with exactly this text in a group (`""` = root); returns its id. */
  createRaw(text: string, group: string): Promise<string>;
  /** Every stored note (trash included) with its group, read from storage. */
  stored(): Promise<{ id: string; group: string; trashed: boolean }[]>;
  /** Every note text is in the search index (the background read after loading finished). */
  indexed(): boolean;
  text(id: string): Promise<string>;
  pin(id: string, pinned: boolean): Promise<void>;
  /** Stored rev of a note. */
  rev(id: string): Promise<string>;
  /** Metadata write that bypasses the store actions (as another writer would; works in a read-only tab). */
  rawPin(id: string, pinned: boolean): Promise<void>;
  /** Trashes and purges a note straight in storage (as another tab would; works in a read-only tab). */
  rawPurge(id: string): Promise<void>;
  /** A vault file `.postapad/<name>` (text + rev), or null when there is none. */
  /** Adds a copy to the unmerged label list, as a closed page that lost a write race would. */
  addUnmergedLabels(text: string): void;
  /** Creates a note with a title in a group (the folders are created too); returns its id. */
  createInGroup(group: string, title: string): Promise<string>;
  vaultFile(name: string): Promise<{ text: string; rev: string } | null>;
  /** Bytes of an attachment of a note, or null when there is none. */
  blob(id: string, name: string): Promise<number[] | null>;
  /** Stores an attachment of a note (as another tab would). */
  putBlob(id: string, name: string, bytes: number[]): Promise<void>;
  /** Names of a note's attachments. */
  blobNames(id: string): Promise<string[]>;
  /** Starts recording the names of attachments read in full (getBlob) and clears the record. */
  recordBlobReads(): Promise<void>;
  /** The attachment names read in full since `recordBlobReads`. */
  blobReads(): string[];
  /** Holds every storage write of this page open until `holdWrites(false)` (a save in flight). */
  holdWrites(on: boolean): void;
  /** This page stops answering requests to hand a note over (a frozen window). */
  ignoreHandoff(on: boolean): void;
  /** Lock state of a note in this page: none, trying, held, elsewhere or moved. */
  lockState(id: string): string;
}

let writeGate: { promise: Promise<void>; open: () => void } | null = null;

export function installTestHook(): void {
  const hook: Omit<PostapadTestHook, "holdWrites" | "ignoreHandoff" | "lockState"> = {
    async setBody(id, body) {
      await startNotes();
      const { text, rev } = await getText(id);
      const s = parseNote(text).source;
      const fm = s.frontmatter ? s.frontmatter.open + s.frontmatter.yaml + s.frontmatter.close : "";
      await rawWrite(id, s.bom + fm + body, rev);
    },
    async setText(id, text) {
      await startNotes();
      const { rev } = await getText(id);
      await rawWrite(id, text, rev);
    },
    ids: () => allEntries().map((e) => e.id),
    createRaw: async (text, group) => {
      await startNotes();
      return (await getBackend().create(text, { group })).id;
    },
    stored: async () => {
      await startNotes();
      const b = getBackend();
      const live = await b.list();
      const gone = await b.list({ in: "trash" });
      return [
        ...live.map((n) => ({ id: n.id, group: n.group, trashed: false })),
        ...gone.map((n) => ({ id: n.id, group: n.group, trashed: true })),
      ];
    },
    indexed: () => getNotesState().indexed,
    text: async (id) => {
      await startNotes();
      return (await getText(id)).text;
    },
    rev: async (id) => {
      await startNotes();
      return (await getText(id)).rev;
    },
    rawPin: async (id, pinned) => {
      await startNotes();
      const { text, rev } = await getText(id);
      await rawWrite(id, updateMetadata(text, { pinned: pinned ? true : null }), rev);
    },
    rawPurge: async (id) => {
      await startNotes();
      const b = getBackend();
      await b.trash(id);
      await b.purge(id);
    },
    createInGroup: async (group, title) => {
      await startNotes();
      const id = ulid();
      const now = formatDateTime();
      const text = createNoteText(
        { id, created: now, updated: now },
        `# ${title}
`,
      );
      return (await getBackend().create(text, { group })).id;
    },
    vaultFile: async (name) => {
      await startNotes();
      try {
        const r = await getBackend().readVaultFile(name as VaultFileName);
        return { text: r.text, rev: r.rev };
      } catch (err) {
        if (err instanceof StorageError && err.code === "not-found") return null;
        throw err;
      }
    },
    blob: async (id, name) => {
      await startNotes();
      try {
        return Array.from(await getBackend().getBlob(id, name));
      } catch (err) {
        if (err instanceof StorageError && err.code === "not-found") return null;
        throw err;
      }
    },
    putBlob: async (id, name, bytes) => {
      await startNotes();
      await getBackend().putBlob(id, name, new Uint8Array(bytes), { type: "text/plain" });
    },
    recordBlobReads: async () => {
      await startNotes();
      const b = getBackend();
      blobReads.length = 0;
      if (recording) return;
      recording = true;
      const get = b.getBlob.bind(b);
      b.getBlob = (id, name) => {
        blobReads.push(name);
        return get(id, name);
      };
    },
    blobReads: () => [...blobReads],
    blobNames: async (id) => {
      await startNotes();
      return (await getBackend().listBlobs(id)).map((b) => b.name);
    },
    addUnmergedLabels: (text) => addUnmergedForTests(text),
    pin: async (id, pinned) => {
      await startNotes();
      await setPinned(id, pinned);
    },
  };
  const full = hook as PostapadTestHook;
  full.holdWrites = (on) => {
    const b = getBackend() as { write: (...a: unknown[]) => Promise<unknown>; __orig?: unknown };
    if (on) {
      if (writeGate) return;
      let open!: () => void;
      writeGate = { promise: new Promise<void>((r) => (open = r)), open };
      const gate = writeGate;
      const orig = b.write.bind(b);
      b.__orig = orig;
      b.write = async (...a: unknown[]) => {
        await gate.promise;
        return orig(...a);
      };
    } else if (writeGate) {
      writeGate.open();
      writeGate = null;
      if (b.__orig) b.write = b.__orig as typeof b.write;
    }
  };
  full.ignoreHandoff = (on) => editLocks().setDeaf(on);
  full.lockState = (id) => editLocks().state(id);
  (globalThis as unknown as { __postapadTest: PostapadTestHook }).__postapadTest = full;
}
