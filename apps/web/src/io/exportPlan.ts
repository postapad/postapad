// Pure planning of an export: which file name and folder every note gets (FORMAT.md 5.3).
// The file content is the exact stored text; nothing here depends on the UI language.
import {
  VAULT_META_DIR,
  fileNameForNote,
  parseNote,
  resolveCollision,
  type FilenameStrategy,
} from "@postapad/core";
import type { ZipEntry } from "./zip";

export interface ExportNote {
  readonly id: string;
  readonly text: string;
  /** Folder path, `""` = root. */
  readonly group: string;
  readonly modifiedAt?: number;
}

/** A file of the vault's `.postapad/` folder, exported byte for byte (FORMAT.md 5.1). */
export interface ExportVaultFile {
  /** Name inside `.postapad/`, e.g. `labels.json`. */
  readonly name: string;
  readonly text: string;
}

export interface ExportBlob {
  readonly noteId: string;
  readonly name: string;
  readonly data: Uint8Array;
}

/** Exact bytes of a stored note text (UTF-8, BOM and line endings as stored). */
export function textBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** File name for one note on its own (no collision handling). */
export function exportFileName(note: ExportNote, strategy: FilenameStrategy): string {
  return fileNameForNote(parseNote(note.text), strategy, note.modifiedAt ?? null);
}

/**
 * Archive entries for notes (callers pass only notes outside the trash): one `.md` per note in
 * its group folder, names made unique per folder with `resolveCollision`, then the attachments of
 * the exported notes under `attachments/<id>/`, then the vault files under `.postapad/`.
 * Order is deterministic (by id). Group folders never start with `.`, so nothing collides with
 * `.postapad/`.
 */
export function planExport(
  notes: readonly ExportNote[],
  strategy: FilenameStrategy,
  blobs: readonly ExportBlob[] = [],
  vaultFiles: readonly ExportVaultFile[] = [],
): ZipEntry[] {
  const sorted = [...notes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const used = new Map<string, string[]>();
  const entries: ZipEntry[] = [];
  const ids = new Set<string>();
  for (const n of sorted) {
    const taken = used.get(n.group) ?? [];
    const name = resolveCollision(exportFileName(n, strategy), taken);
    taken.push(name);
    used.set(n.group, taken);
    ids.add(n.id);
    entries.push({ name: n.group === "" ? name : `${n.group}/${name}`, data: textBytes(n.text) });
  }
  const taken = new Map<string, string[]>();
  for (const b of blobs) {
    if (!ids.has(b.noteId)) continue;
    const dir = `attachments/${b.noteId}`;
    const list = taken.get(dir) ?? [];
    const name = resolveCollision(b.name, list);
    list.push(name);
    taken.set(dir, list);
    entries.push({ name: `${dir}/${name}`, data: b.data });
  }
  for (const f of vaultFiles) {
    entries.push({ name: `${VAULT_META_DIR}/${f.name}`, data: textBytes(f.text) });
  }
  return entries;
}

/** `postapad-export-YYYY-MM-DD.zip` in local time. */
export function exportArchiveName(now: Date): string {
  const p = (n: number, w = 2): string => String(n).padStart(w, "0");
  return `postapad-export-${p(now.getFullYear(), 4)}-${p(now.getMonth() + 1)}-${p(now.getDate())}.zip`;
}
