// Export and import actions on top of the notes store. The pure parts live in exportPlan/importPlan/zip.
import { LABELS_FILE_NAME, ulid, type StorageBackend } from "@postapad/core";
import { labelsFileForExport } from "../labels/store";
import { getSettings } from "../settings";
import { getBackend, getText, runBulk, selectedEntry } from "../notes/store";
import { downloadBytes } from "./download";
import {
  exportArchiveName,
  exportFileName,
  planExport,
  textBytes,
  type ExportBlob,
  type ExportNote,
} from "./exportPlan";
import { planImport, withNewId, type ImportFile, type ImportItem } from "./importPlan";
import { writeZip } from "./zip";

/** Exports the selected note as the exact stored text in a `.md` file. */
export async function exportCurrentNote(): Promise<boolean> {
  const e = selectedEntry();
  if (!e) return false;
  const { text } = await getText(e.id);
  const name = exportFileName(
    { id: e.id, text, group: "", modifiedAt: e.modified },
    getSettings().filenameMode,
  );
  downloadBytes(name, textBytes(text), "text/markdown;charset=utf-8");
  return true;
}

/** Reads every note outside the trash, with attachments when the backend has them. */
export async function collectExport(
  b: StorageBackend,
): Promise<{ notes: ExportNote[]; blobs: ExportBlob[] }> {
  const notes: ExportNote[] = [];
  const blobs: ExportBlob[] = [];
  for (const s of await b.list()) {
    const rec = await b.read(s.id);
    notes.push({ id: rec.id, text: rec.text, group: rec.group, modifiedAt: rec.modifiedAt });
    if (b.capabilities.blobs) {
      for (const info of await b.listBlobs(rec.id)) {
        blobs.push({ noteId: rec.id, name: info.name, data: await b.getBlob(rec.id, info.name) });
      }
    }
  }
  return { notes, blobs };
}

/**
 * Exports every note outside the trash as one `.zip` (groups are folders), with the label definitions as
 * `.postapad/labels.json`. Returns the note count.
 */
export async function exportAllNotes(): Promise<number> {
  const { notes, blobs } = await collectExport(getBackend());
  const labels = { name: LABELS_FILE_NAME, text: await labelsFileForExport() };
  const now = new Date();
  const zip = writeZip(planExport(notes, getSettings().filenameMode, blobs, [labels]), now);
  downloadBytes(exportArchiveName(now), zip, "application/zip");
  return notes.length;
}

export interface ImportSummary {
  imported: number;
  /** Imported with a new id because the id already existed. */
  keptBoth: number;
  skipped: number;
  refused: { name: string; reason: string }[];
}

export type ConflictChoice = "keep-both" | "skip";

/**
 * Imports files as notes. When some files carry an id that already exists, `askConflicts` decides
 * once for all of them; nothing is overwritten. Every file ends up stored or listed in the summary
 * (skipped, refused, or `store-failed` with the reason); one failing file never stops the others.
 * `onProgress` gets (files handled, files in total) after each file.
 */
export async function importFiles(
  files: readonly ImportFile[],
  askConflicts: (names: string[]) => Promise<ConflictChoice>,
  onProgress?: (done: number, total: number) => void,
): Promise<ImportSummary> {
  const b = getBackend();
  const existing = new Set<string>();
  for (const s of [...(await b.list()), ...(await b.list({ in: "trash" }))]) existing.add(s.id);
  const items = planImport(files, existing, { now: Date.now(), newId: () => ulid() });
  const conflicts = items.filter(
    (i): i is ImportItem & { status: "conflict" } => i.status === "conflict",
  );
  const choice: ConflictChoice =
    conflicts.length > 0 ? await askConflicts(conflicts.map((c) => c.name)) : "skip";
  const sum: ImportSummary = { imported: 0, keptBoth: 0, skipped: 0, refused: [] };
  await runBulk(async () => {
    let done = 0;
    for (const it of items) {
      if (it.status === "refused") {
        sum.refused.push({ name: it.name, reason: it.reason });
      } else if (it.status === "conflict" && choice === "skip") {
        sum.skipped++;
      } else {
        try {
          const text = it.status === "conflict" ? withNewId(it.text, ulid()) : it.text;
          await b.create(text);
          sum.imported++;
          if (it.status === "conflict") sum.keptBoth++;
        } catch (err) {
          console.warn("import: could not store a file", err);
          sum.refused.push({ name: it.name, reason: "store-failed" });
        }
      }
      done++;
      if (onProgress && (done % 25 === 0 || done === items.length)) {
        onProgress(done, items.length);
        await new Promise<void>((r) => setTimeout(r, 0)); // let the progress line paint
      }
    }
  });
  return sum;
}
