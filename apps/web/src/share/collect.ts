// Reads what a share holds from storage. Attachments are only listed (not read) until the bundle is built.
import type { StorageBackend } from "@postapad/core";
import type { ExportBlob, ExportNote } from "../io/exportPlan";

export async function readShareNotes(
  b: StorageBackend,
  ids: readonly string[],
): Promise<ExportNote[]> {
  const out: ExportNote[] = [];
  for (const id of ids) {
    const rec = await b.read(id);
    out.push({ id: rec.id, text: rec.text, group: rec.group, modifiedAt: rec.modifiedAt });
  }
  return out;
}

export interface BlobTotals {
  readonly count: number;
  readonly bytes: number;
}

/** How many attachments the notes have and how big they are. */
export async function countShareBlobs(
  b: StorageBackend,
  ids: readonly string[],
): Promise<BlobTotals> {
  if (!b.capabilities.blobs) return { count: 0, bytes: 0 };
  let count = 0;
  let bytes = 0;
  for (const id of ids) {
    for (const info of await b.listBlobs(id)) {
      count++;
      bytes += info.size;
    }
  }
  return { count, bytes };
}

export async function readShareBlobs(
  b: StorageBackend,
  ids: readonly string[],
): Promise<ExportBlob[]> {
  if (!b.capabilities.blobs) return [];
  const out: ExportBlob[] = [];
  for (const id of ids) {
    for (const info of await b.listBlobs(id)) {
      out.push({ noteId: id, name: info.name, data: await b.getBlob(id, info.name) });
    }
  }
  return out;
}
