// Test-only hook, compiled in only when the build sets VITE_E2E=1. OPFS files cannot be back-dated, so the tests
// plant an unreferenced file and run the sweep with a chosen grace period instead.
import { getBackend } from "../notes/store";
import { DEFAULT_DB_NAME } from "./idb-backend";
import { sweepNow } from "./blob-sweep-startup";
import type { SweepResult } from "./blob-sweep";

export interface SweepTestHook {
  /** Writes an attachment file that no row refers to; returns `<note id>/<file>`. */
  plantOrphan(noteId: string, bytes: number[]): Promise<string>;
  /** `<note id>/<file>` of every file in the app's OPFS directory. */
  files(): Promise<string[]>;
  /** Stores an attachment through the app's backend (so a row refers to its file). */
  attach(noteId: string, name: string, bytes: number[]): Promise<void>;
  readAttachment(noteId: string, name: string): Promise<number[]>;
  /** Moves a note to the trash (its attachment rows stay). */
  trash(noteId: string): Promise<void>;
  sweep(graceMs: number | undefined): Promise<SweepResult>;
}

async function dbDir(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(DEFAULT_DB_NAME, { create: true });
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
    async files() {
      const out: string[] = [];
      const root = (await dbDir()) as unknown as {
        entries(): AsyncIterable<[string, FileSystemHandle]>;
      };
      for await (const [id, h] of root.entries()) {
        if (h.kind !== "directory") continue;
        const sub = h as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> };
        for await (const [f] of sub.entries()) out.push(`${id}/${f}`);
      }
      return out.sort();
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
    sweep: (graceMs) => sweepNow(graceMs === undefined ? {} : { graceMs }),
  };
  (globalThis as unknown as { __postapadSweepTest: SweepTestHook }).__postapadSweepTest = hook;
}
