// The list behind the Attachments view: every stored attachment of every note, with the facts the view shows. The
// pure parts (which attachments a note's text embeds, filtering, totals) are unit-tested; `loadInventory` only reads.
import {
  findEmbeds,
  matchAttachment,
  splitNoteSource,
  StorageError,
  type BlobInfo,
  type StorageBackend,
} from "@postapad/core";

export interface AttachmentRow {
  readonly noteId: string;
  readonly noteTitle: string;
  readonly noteTrashed: boolean;
  readonly name: string;
  readonly size: number;
  readonly type: string;
  readonly modifiedAt: number;
  /** When the file was deleted (moved to the trash); `null` for a file in use. */
  readonly trashedAt: number | null;
  /** The note's text has an embed `![[name]]` that shows this file. */
  readonly embedded: boolean;
}

/** The stored names that the embeds of `text` refer to (FORMAT.md §6.5: the note's own attachments only). */
export function embeddedNames(text: string, stored: readonly string[]): Set<string> {
  const out = new Set<string>();
  if (!text.includes("![[") || stored.length === 0) return out;
  for (const e of findEmbeds(splitNoteSource(text).body)) {
    const hit = matchAttachment(e.name, stored);
    if (hit !== null) out.add(hit);
  }
  return out;
}

export type InventoryFilter = "all" | "unused" | "deleted";

/** Rows that match the search text (name, type, note title; case-insensitive) and the filter. */
export function filterRows(
  rows: readonly AttachmentRow[],
  query: string,
  filter: InventoryFilter,
): AttachmentRow[] {
  const q = query.trim().toLowerCase();
  return rows.filter((r) => {
    const deleted = r.trashedAt !== null;
    if (filter === "deleted" ? !deleted : deleted) return false;
    if (filter === "unused" && r.embedded) return false;
    return (
      q === "" ||
      r.name.toLowerCase().includes(q) ||
      r.type.toLowerCase().includes(q) ||
      r.noteTitle.toLowerCase().includes(q)
    );
  });
}

/** Bytes stored by all rows (deleted files still take their space until their note is purged). */
export const totalBytes = (rows: readonly AttachmentRow[]): number =>
  rows.reduce((n, r) => n + r.size, 0);

export type InventorySort = "name" | "size" | "date";

/** A sorted copy: name A-Z (then note), biggest size first, newest first. */
export function sortRows(rows: readonly AttachmentRow[], by: InventorySort): AttachmentRow[] {
  const byName = (a: AttachmentRow, b: AttachmentRow): number =>
    a.name.localeCompare(b.name) || a.noteId.localeCompare(b.noteId);
  return [...rows].sort((a, b) =>
    by === "size"
      ? b.size - a.size || byName(a, b)
      : by === "date"
        ? b.modifiedAt - a.modifiedAt || byName(a, b)
        : byName(a, b),
  );
}

export interface NoteRef {
  readonly id: string;
  readonly title: string;
  readonly trashed: boolean;
}

/** A note that is gone has nothing to show; any other failure must not look like "no attachments". */
const goneOr =
  <T>(empty: T) =>
  (err: unknown): T => {
    if (err instanceof StorageError && err.code === "not-found") return empty;
    throw err;
  };

/** Reads every attachment (also deleted ones) of `notes`. Notes are read one after another: no burst of reads. */
export async function loadInventory(
  backend: StorageBackend,
  notes: readonly NoteRef[],
): Promise<AttachmentRow[]> {
  const rows: AttachmentRow[] = [];
  if (!backend.capabilities.blobs) return rows;
  for (const n of notes) {
    const blobs = await backend
      .listBlobs(n.id, { includeTrashed: true })
      .catch(goneOr<BlobInfo[]>([]));
    if (blobs.length === 0) continue;
    const text = await backend
      .read(n.id)
      .then((r) => r.text)
      .catch(goneOr(""));
    const used = embeddedNames(
      text,
      blobs.map((b) => b.name),
    );
    for (const b of blobs) {
      rows.push({
        noteId: n.id,
        noteTitle: n.title,
        noteTrashed: n.trashed,
        name: b.name,
        size: b.size,
        type: b.type,
        modifiedAt: b.modifiedAt,
        trashedAt: b.trashedAt,
        embedded: used.has(b.name),
      });
    }
  }
  return rows;
}

/**
 * Moves an attachment to the trash unless its note now embeds it. `settle` writes the note's pending edits first, so
 * the check reads the text as it is now, not as it was when the list was loaded. Returns false when refused.
 */
export async function trashIfUnused(
  backend: StorageBackend,
  noteId: string,
  name: string,
  settle: (noteId: string) => Promise<void>,
): Promise<boolean> {
  await settle(noteId);
  const text = (await backend.read(noteId)).text;
  const stored = (await backend.listBlobs(noteId)).map((b) => b.name);
  if (embeddedNames(text, stored).has(name)) return false;
  await backend.trashBlob(noteId, name);
  return true;
}
