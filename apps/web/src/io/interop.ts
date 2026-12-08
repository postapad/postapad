// Import from and export to other note apps (docs/IMPORT-EXPORT.md): pick files, convert in core, show the preview,
// store through the backend into a new import group, report. Nothing existing is overwritten or removed.
import {
  EXPORTERS,
  IMPORTERS,
  IMPORT_APP_LABELS,
  flagmarkShaOfNote,
  formatDateTime,
  mimeForName,
  importGroupName,
  parseNote,
  resolveCollision,
  sanitizeTitle,
  splitNoteSource,
  ulid,
  updateMetadata,
  writeZip,
  type ConvertResult,
  type ExportApp,
  type ExportNote as InteropExportNote,
  type InteropApp,
  type LossKind,
  type ReportedField,
  type SkippedFile,
  type SourceFile,
} from "@postapad/core";
import { t } from "../i18n";
import { getSettings } from "../settings";
import {
  canWrite,
  flushPending,
  getBackend,
  getText,
  runBulk,
  selectedEntry,
  trashGroup,
} from "../notes/store";
import { saveBytes } from "./download";
import { collectExport } from "./actions";
import { exportFileName } from "./exportPlan";
import { withNewId } from "./importPlan";
import { readSourceFiles, type PickKind } from "./sourceFiles";
import { setIoState } from "./state";
import { ZipReadError } from "./zipRead";

export interface NotionDue {
  mode: "auto" | "none" | "named";
  name: string;
}

/** The dialog the user confirms before anything is stored. */
export interface ImportPreview {
  app: InteropApp;
  source: readonly SourceFile[];
  result: ConvertResult;
  /** Full path of the group the notes go to. */
  group: string;
  /** Notes whose id is already used by a note here (trash included). */
  conflicts: number;
  conflictChoice: "keep-both" | "skip";
  /** Flagmark: reviews of a PDF that is already stored as a note (converted note id -> stored note). */
  matches: readonly ReviewMatch[];
  /** What to do with `matches`: keep both (default) or write the new text into the stored note. */
  matchChoice: "keep-both" | "update";
  due: NotionDue;
}

export interface ReviewMatch {
  /** Id of the converted note. */
  noteId: string;
  /** The stored note of the same PDF. */
  existingId: string;
  title: string;
}

export interface InteropReport {
  kind: "import" | "export";
  app: string;
  /** Import group (import only). */
  group: string;
  stored: number;
  keptBoth: number;
  skippedConflicts: number;
  trashed: number;
  /** Stored notes whose text was replaced by a newer review (the old text stays in their history). */
  updated: number;
  attachments: number;
  attachmentsNotStored: number;
  failed: { name: string; reason: string }[];
  lossy: Readonly<Partial<Record<LossKind, number>>>;
  skippedFiles: readonly SkippedFile[];
  fields: readonly ReportedField[];
  /** Export: the saved file name. */
  fileName: string;
  /** The notes stored by an import (for undo); empty after undo. */
  undone: boolean;
}

const deviceOffset = (): number => -new Date().getTimezoneOffset();

async function existingIds(): Promise<Set<string>> {
  const b = getBackend();
  const ids = new Set<string>();
  for (const s of [...(await b.list()), ...(await b.list({ in: "trash" }))]) ids.add(s.id);
  return ids;
}

function convert(app: InteropApp, source: readonly SourceFile[], due: NotionDue): ConvertResult {
  const importer = IMPORTERS[app];
  return importer.convert(source, {
    now: Date.now(),
    offsetMinutes: deviceOffset(),
    newId: () => ulid(),
    ...(app === "notion"
      ? { notionDueColumn: due.mode === "auto" ? undefined : due.mode === "none" ? null : due.name }
      : {}),
  });
}

const countConflicts = (result: ConvertResult, ids: ReadonlySet<string>): number =>
  result.notes.filter((n) => ids.has(n.id.toUpperCase())).length;

/** Stored reviews of the same PDF (same title and hash prefix) as the converted reviews; one stored note per review. */
async function findReviewMatches(result: ConvertResult): Promise<ReviewMatch[]> {
  const reviews = result.notes.flatMap((n) => {
    const title = parseNote(n.text).metadata.known.title;
    const sha = flagmarkShaOfNote(n.text);
    return title !== undefined && sha !== null ? [{ id: n.id, title, sha }] : [];
  });
  if (reviews.length === 0) return [];
  const b = getBackend();
  // Several stored reviews of one PDF: the oldest (ids sort by creation time) is the one an update goes to, whatever
  // order the list is in.
  const stored = (await b.list())
    .filter((s) => s.title !== null)
    .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  const taken = new Set<string>();
  const out: ReviewMatch[] = [];
  for (const r of reviews) {
    for (const s of stored) {
      if (s.title !== r.title || taken.has(s.id) || s.readOnly !== null) continue;
      if (flagmarkShaOfNote((await b.read(s.id)).text) !== r.sha) continue;
      taken.add(s.id);
      out.push({ noteId: r.id, existingId: s.id, title: r.title });
      break;
    }
  }
  return out;
}

const pickError = (err: unknown): string => {
  if (err instanceof ZipReadError) {
    return err.reason === "too-large"
      ? t("io.interop.error.large", "This archive is too large to import here.")
      : t("io.interop.error.zip", "This is not a ZIP archive Postapad can read.");
  }
  return t("io.interop.error.read", "The files could not be read.");
};

/** Reads the picked files, converts them and opens the preview. */
export async function beginInteropImport(
  app: InteropApp,
  pick: PickKind,
  files: readonly File[],
): Promise<void> {
  if (files.length === 0) return;
  if (!canWrite()) {
    setIoState({
      summary: null,
      error: t("io.error.readOnly", "Notes cannot be changed in this tab right now."),
    });
    return;
  }
  setIoState({ summary: null, error: null, report: null });
  try {
    const source = await readSourceFiles(files, pick);
    const due: NotionDue = { mode: "auto", name: "" };
    const result = convert(app, source, due);
    const ids = await existingIds();
    const group = importGroupName(app, Date.now(), deviceOffset(), await getBackend().listGroups());
    const matches = app === "flagmark" ? await findReviewMatches(result) : [];
    setIoState({
      preview: {
        app,
        source,
        result,
        group,
        conflicts: countConflicts(result, ids),
        conflictChoice: "keep-both",
        matches,
        matchChoice: "keep-both",
        due,
      },
    });
  } catch (err) {
    console.warn("import failed", err);
    setIoState({ error: pickError(err) });
  }
}

/** Changes a choice in the preview; a new Notion due column converts again. */
export async function updatePreview(
  p: ImportPreview,
  patch: Partial<Pick<ImportPreview, "conflictChoice" | "matchChoice" | "due">>,
): Promise<void> {
  const next = { ...p, ...patch };
  if (patch.due) {
    try {
      next.result = convert(p.app, p.source, patch.due);
      next.conflicts = countConflicts(next.result, await existingIds());
    } catch (err) {
      console.warn("import failed", err);
      setIoState({ preview: null, error: pickError(err) });
      return;
    }
  }
  setIoState({ preview: next });
}

export const cancelPreview = (): void => setIoState({ preview: null });

const groupFor = (base: string, relative: string): string =>
  [
    base,
    ...relative
      .split("/")
      .filter((s) => s !== "")
      .map(sanitizeTitle),
  ].join("/");

/** Stores the previewed notes in the import group. Existing notes are never touched. */
export async function confirmImport(p: ImportPreview): Promise<void> {
  setIoState({ preview: null, progress: { done: 0, total: p.result.notes.length, notes: true } });
  const guard = (e: BeforeUnloadEvent) => e.preventDefault();
  window.addEventListener("beforeunload", guard);
  const report: InteropReport = {
    kind: "import",
    app: IMPORT_APP_LABELS[p.app],
    group: p.group,
    stored: 0,
    keptBoth: 0,
    skippedConflicts: 0,
    trashed: 0,
    updated: 0,
    attachments: 0,
    attachmentsNotStored: 0,
    failed: [],
    lossy: p.result.report.lossy,
    skippedFiles: p.result.report.skipped,
    fields: p.result.report.fields,
    fileName: "",
    undone: false,
  };
  try {
    const b = getBackend();
    const ids = await existingIds();
    await runBulk(async () => {
      const items: {
        note: ConvertResult["notes"][number];
        id: string;
        text: string;
        kept: boolean;
      }[] = [];
      const updating = new Map(
        (p.matchChoice === "update" ? p.matches : []).map((m) => [m.noteId, m.existingId]),
      );
      for (const [noteId, existingId] of updating) {
        const note = p.result.notes.find((n) => n.id === noteId);
        if (note === undefined) continue;
        try {
          await updateReview(existingId, note.text);
          report.updated++;
        } catch (err) {
          console.warn("import: could not update a note", err);
          report.failed.push({ name: note.sourcePath || existingId, reason: "store-failed" });
        }
      }
      for (const note of p.result.notes) {
        if (updating.has(note.id)) continue;
        const conflict = ids.has(note.id.toUpperCase());
        if (conflict && p.conflictChoice === "skip") {
          report.skippedConflicts++;
          continue;
        }
        const id = conflict ? ulid() : note.id;
        items.push({
          note,
          id,
          text: conflict ? withNewId(note.text, id) : note.text,
          kept: conflict,
        });
      }
      const results = await b.createMany(
        items.map((i) => ({ text: i.text, group: groupFor(p.group, i.note.group) })),
        {
          chunkSize: 200,
          onChunk: (n) => setIoState({ progress: { done: n, total: items.length, notes: true } }),
        },
      );
      for (const [k, item] of items.entries()) {
        const r = results[k]!;
        const name = item.note.sourcePath || item.id;
        if (!r.ok) {
          console.warn("import: could not store a note", r.error);
          report.failed.push({ name, reason: "store-failed" });
          continue;
        }
        report.stored++;
        if (item.kept) report.keptBoth++;
        for (const a of item.note.attachments) {
          if (!b.capabilities.blobs) {
            report.attachmentsNotStored++;
            continue;
          }
          try {
            await b.putBlob(r.note.id, a.name, a.bytes, { type: mimeForName(a.name) });
            report.attachments++;
          } catch (err) {
            console.warn("import: could not store an attachment", err);
            report.attachmentsNotStored++;
          }
        }
        if (item.note.trashed) {
          try {
            await b.trash(r.note.id);
            report.trashed++;
          } catch (err) {
            // The note is stored; only moving it to the trash failed. One note never aborts the whole import.
            console.warn("import: could not move a note to the trash", err);
          }
        }
      }
    });
    setIoState({ report });
  } catch (err) {
    console.warn("import failed", err);
    setIoState({ error: t("io.error.import", "Import failed.") });
  } finally {
    window.removeEventListener("beforeunload", guard);
    setIoState({ progress: null });
  }
}

/**
 * Writes a newer review into the stored note of the same PDF: its frontmatter stays as it is (`updated` is set),
 * the body becomes the imported file's text byte for byte. The old text is saved as a revision first, and the
 * new one after, so nothing is lost.
 */
async function updateReview(existingId: string, importedText: string): Promise<void> {
  const b = getBackend();
  const rec = await b.read(existingId);
  const old = splitNoteSource(rec.text);
  const head = rec.text.slice(0, rec.text.length - old.body.length);
  const text = updateMetadata(head + splitNoteSource(importedText).body, {
    updated: formatDateTime(Date.now(), deviceOffset()),
  });
  await b.saveRevision(existingId);
  await b.write(existingId, text, { expectedRev: rec.rev });
  await b.saveRevision(existingId);
}

/** Moves the whole import group to the trash (restorable from there). */
export async function undoImport(report: InteropReport): Promise<void> {
  try {
    await trashGroup(report.group);
    setIoState({ report: { ...report, undone: true } });
  } catch (err) {
    console.warn("undo import failed", err);
    setIoState({
      error: t("io.error.undo", "The imported notes could not be moved to the trash."),
    });
  }
}

export const closeReport = (): void => setIoState({ report: null });

/** Exports every note outside the trash to another app's format. Returns the note count. */
export async function exportToApp(app: ExportApp): Promise<number> {
  const { notes, blobs } = await collectExport(getBackend());
  if (notes.length === 0) {
    setIoState({ error: t("io.interop.error.empty", "There are no notes to export.") });
    return 0;
  }
  const mode = getSettings().filenameMode;
  const taken = new Map<string, string[]>();
  const list: InteropExportNote[] = [...notes]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((n) => {
      const used = taken.get(n.group) ?? [];
      const fileName = resolveCollision(exportFileName(n, mode), used);
      used.push(fileName);
      taken.set(n.group, used);
      return {
        id: n.id as InteropExportNote["id"],
        group: n.group,
        fileName,
        text: n.text,
        attachments: blobs
          .filter((x) => x.noteId === n.id)
          .map((x) => ({ name: x.name, bytes: x.data })),
      };
    });
  const now = new Date();
  const out = EXPORTERS[app].export(list, { now: now.getTime(), offsetMinutes: deviceOffset() });
  const p = (n: number, w = 2): string => String(n).padStart(w, "0");
  const day = `${p(now.getFullYear(), 4)}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
  let fileName: string;
  if (out.files.length === 1 && app === "enex") {
    const f = out.files[0]!;
    fileName = f.path.split("/").pop() ?? `postapad-${day}.enex`;
    await saveBytes(fileName, f.bytes, "application/xml");
  } else {
    fileName = `postapad-${app === "enex" ? "evernote" : app}-${day}.zip`;
    const zip = writeZip(
      out.files.map((f) => ({ name: f.path, data: f.bytes })),
      now,
    );
    await saveBytes(fileName, zip, "application/zip");
  }
  setIoState({
    report: {
      kind: "export",
      app: app === "enex" ? "Evernote" : IMPORT_APP_LABELS[app],
      group: "",
      stored: notes.length,
      keptBoth: 0,
      skippedConflicts: 0,
      trashed: 0,
      updated: 0,
      attachments: blobs.length,
      attachmentsNotStored: 0,
      failed: [],
      lossy: out.lossy,
      skippedFiles: [],
      fields: [],
      fileName,
      undone: false,
    },
  });
  return notes.length;
}

/** Exports the selected note as a Flagmark review: its body only, byte for byte. Returns false when no note is selected. */
export async function exportFlagmarkReview(): Promise<boolean> {
  const e = selectedEntry();
  if (!e) return false;
  await flushPending(e.id);
  const { text } = await getText(e.id);
  const mode = getSettings().filenameMode;
  const fileName = exportFileName({ id: e.id, text, group: "", modifiedAt: e.modified }, mode);
  const out = EXPORTERS.flagmark.export(
    [{ id: e.id as InteropExportNote["id"], group: "", fileName, text, attachments: [] }],
    { now: Date.now(), offsetMinutes: deviceOffset() },
  );
  const f = out.files[0]!;
  await saveBytes(f.path, f.bytes, "text/markdown;charset=utf-8");
  setIoState({
    report: {
      kind: "export",
      app: IMPORT_APP_LABELS.flagmark,
      group: "",
      stored: 1,
      keptBoth: 0,
      skippedConflicts: 0,
      trashed: 0,
      updated: 0,
      attachments: 0,
      attachmentsNotStored: 0,
      failed: [],
      lossy: out.lossy,
      skippedFiles: [],
      fields: [],
      fileName: f.path,
      undone: false,
    },
  });
  return true;
}
