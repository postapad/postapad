// Test-only hook, compiled in only when the build sets VITE_E2E=1. OPFS files cannot be back-dated, so the tests
// plant an unreferenced file and run the sweep with a chosen grace period instead.
import { getBackend } from "../notes/store";
import { DEFAULT_DB_NAME } from "./idb-backend";
import { QUARANTINE_DIR } from "./blob-store";
import { sweepNow } from "./blob-sweep-startup";
import type { SweepResult } from "./blob-sweep";

export interface SweepTestHook {
  /** Writes an attachment file that no row refers to; returns `<note id>/<file>`. */
  plantOrphan(noteId: string, bytes: number[]): Promise<string>;
  /** `<note id>/<file>` of every file in the note folders of the app's OPFS directory. */
  files(): Promise<string[]>;
  /** `<note id>/<time>.<file>` of every file in the quarantine folder. */
  quarantined(): Promise<string[]>;
  /** Moves `<note id>/<file>` into the quarantine as a sweep would (stands in for a sweep that raced a write). */
  quarantine(path: string): Promise<void>;
  /** Stores an attachment through the app's backend (so a row refers to its file). */
  attach(noteId: string, name: string, bytes: number[]): Promise<void>;
  readAttachment(noteId: string, name: string): Promise<number[]>;
  /** Moves a note to the trash (its attachment rows stay). */
  trash(noteId: string): Promise<void>;
  sweep(graceMs: number | undefined, quarantineMs?: number): Promise<SweepResult>;
}

async function dbDir(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(DEFAULT_DB_NAME, { create: true });
}

interface Listable {
  entries(): AsyncIterable<[string, FileSystemHandle]>;
}

/** `<folder>/<file>` of every file one level below `dir`, without the folders in `skip`. */
async function filesBelow(dir: FileSystemDirectoryHandle, skip: string[]): Promise<string[]> {
  const out: string[] = [];
  for await (const [id, h] of (dir as unknown as Listable).entries()) {
    if (h.kind !== "directory" || skip.includes(id)) continue;
    for await (const [f] of (h as unknown as Listable).entries()) out.push(`${id}/${f}`);
  }
  return out.sort();
}

export function installSweepTestHook(): void {
  const hook: SweepTestHook = {
    async plantOrphan(noteId, bytes) {
      const dir = await (await dbDir()).getDirectoryHandle(noteId, { create: true });
      const file = `${Date.now().toString(36)}-orphan.bin`;
      const w = await (await dir.getFileHandle(file, { create: true })).createWritable();
      await w.write(new Uint8Array(bytes));
      await w.close();
      return `${noteId}/${file}`;
    },
    files: async () => filesBelow(await dbDir(), [QUARANTINE_DIR]),
    async quarantined() {
      const dir = await (await dbDir()).getDirectoryHandle(QUARANTINE_DIR, { create: true });
      return filesBelow(dir, []);
    },
    async quarantine(path) {
      const [noteId, file] = path.split("/") as [string, string];
      const dir = await (await dbDir()).getDirectoryHandle(noteId);
      const bytes = new Uint8Array(
        await (await (await dir.getFileHandle(file)).getFile()).arrayBuffer(),
      );
      const held = await (
        await (await dbDir()).getDirectoryHandle(QUARANTINE_DIR, { create: true })
      ).getDirectoryHandle(noteId, { create: true });
      const w = await (
        await held.getFileHandle(`${Date.now()}.${file}`, { create: true })
      ).createWritable();
      await w.write(bytes);
      await w.close();
      await dir.removeEntry(file);
    },
    async attach(noteId, name, bytes) {
      await getBackend().putBlob(noteId, name, new Uint8Array(bytes));
    },
    async readAttachment(noteId, name) {
      return [...(await getBackend().getBlob(noteId, name))];
    },
    async trash(noteId) {
      await getBackend().trash(noteId);
    },
    sweep: (graceMs, quarantineMs) =>
      sweepNow({
        ...(graceMs === undefined ? {} : { graceMs }),
        ...(quarantineMs === undefined ? {} : { quarantineMs }),
      }),
  };
  (globalThis as unknown as { __postapadSweepTest: SweepTestHook }).__postapadSweepTest = hook;
}
