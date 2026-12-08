// Export and import actions on top of the notes store. The pure parts live in exportPlan/importPlan/zip.
import {
  LABELS_FILE_NAME,
  displayTitle,
  markdownToBeamer,
  parseNote,
  splitNoteSource,
  ulid,
  type StorageBackend,
  type Ulid,
} from "@postapad/core";
import { getLabelDefs, labelsFileForExport } from "../labels/store";
import { codeModeOf } from "../editor/code-mode";
import { flattenWithNotes } from "../note-embed/vault";
import { getSettings } from "../settings";
import { flushPending, getBackend, getText, runBulk, selectedEntry } from "../notes/store";
import { saveBytes } from "./download";
import {
  exportArchiveName,
  exportFileName,
  planExport,
  textBytes,
  type ExportBlob,
  type ExportNote,
} from "./exportPlan";
import { planImport, withNewId, type ImportFile, type ImportItem } from "./importPlan";
import { writeZip } from "@postapad/core";
import { isDefaultProfile } from "../profiles/active";
import { currentProfile, profileLabel } from "../profiles/view";

/** Exports the selected note as the exact stored text in a `.md` file. */
export async function exportCurrentNote(): Promise<boolean> {
  const e = selectedEntry();
  if (!e) return false;
  const { text } = await getText(e.id);
  const name = exportFileName(
    { id: e.id, text, group: "", modifiedAt: e.modified },
    getSettings().filenameMode,
  );
  await saveBytes(name, textBytes(text), "text/markdown;charset=utf-8");
  return true;
}

/**
 * Exports the selected note with the notes it embeds written out in place (docs/FORMAT.md 6.6): the frontmatter is
 * the note's own, byte for byte, and the body is the flattened text. The stored notes are not changed.
 */
export async function exportCurrentNoteInline(): Promise<boolean> {
  const e = selectedEntry();
  if (!e) return false;
  await flushPending(e.id);
  const { text } = await getText(e.id);
  const body = splitNoteSource(text).body;
  let out = text;
  if (codeModeOf(text) === false) {
    const flat = await flattenWithNotes(
      { key: e.id, id: e.id as Ulid, trashed: false, code: false, body },
      body,
    );
    out = text.slice(0, text.length - body.length) + flat.text;
  }
  const name = exportFileName(
    { id: e.id, text, group: "", modifiedAt: e.modified },
    getSettings().filenameMode,
  );
  await saveBytes(name, textBytes(out), "text/markdown;charset=utf-8");
  return true;
}

/** Exports the selected note as a LaTeX Beamer file (.tex); the text is converted by core and never depends on the UI language. */
export async function exportCurrentNoteBeamer(): Promise<boolean> {
  const e = selectedEntry();
  if (!e) return false;
  await flushPending(e.id);
  const { text } = await getText(e.id);
  const tex = markdownToBeamer(text, {
    title: displayTitle(parseNote(text)),
    labelSet: getLabelDefs().map((l) => l.name),
  });
  const name = exportFileName(
    { id: e.id, text, group: "", modifiedAt: e.modified },
    getSettings().filenameMode,
  ).replace(/.md$/i, ".tex");
  await saveBytes(name, textBytes(tex), "application/x-tex;charset=utf-8");
  return true;
}

/** Reads every note outside the trash, with attachments when the backend has them. */
export async function collectExport(
  b: StorageBackend,
  only?: ReadonlySet<string>,
): Promise<{ notes: ExportNote[]; blobs: ExportBlob[] }> {
  const notes: ExportNote[] = [];
  const blobs: ExportBlob[] = [];
  for (const s of await b.list()) {
    if (only && !only.has(s.id)) continue;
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
  return exportNotes();
}

/** Like `exportAllNotes`, limited to the given note ids (all notes when `ids` is omitted). Returns the note count. */
export async function exportNotes(ids?: readonly string[]): Promise<number> {
  const { notes, blobs } = await collectExport(getBackend(), ids ? new Set(ids) : undefined);
  const labels = { name: LABELS_FILE_NAME, text: await labelsFileForExport() };
  const now = new Date();
  const zip = writeZip(planExport(notes, getSettings().filenameMode, blobs, [labels]), now);
  const cur = currentProfile();
  const profileName = isDefaultProfile() ? null : profileLabel(cur);
  await saveBytes(exportArchiveName(now, profileName), zip, "application/zip");
  return notes.length;
}

/** Notes per storage commit while importing. */
const IMPORT_CHUNK = 200;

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
    const stores: { name: string; text: string; kept: boolean }[] = [];
    let handled = 0;
    for (const it of items) {
      if (it.status === "refused") {
        sum.refused.push({ name: it.name, reason: it.reason });
        handled++;
      } else if (it.status === "conflict" && choice === "skip") {
        sum.skipped++;
        handled++;
      } else {
        const kept = it.status === "conflict";
        stores.push({ name: it.name, text: kept ? withNewId(it.text, ulid()) : it.text, kept });
      }
    }
    onProgress?.(handled, items.length);
    // One transaction per chunk: a full disk loses only the chunk it hits, and the files that failed are named.
    const base = handled;
    const results = await b.createMany(
      stores.map((st) => ({ text: st.text })),
      {
        chunkSize: IMPORT_CHUNK,
        onChunk: (n) => {
          onProgress?.(base + n, items.length);
        },
      },
    );
    stores.forEach((st, i) => {
      const r = results[i]!;
      if (r.ok) {
        sum.imported++;
        if (st.kept) sum.keptBoth++;
      } else {
        console.warn("import: could not store a file", r.error);
        sum.refused.push({ name: st.name, reason: "store-failed" });
      }
    });
  });
  return sum;
}
