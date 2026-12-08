// Flagmark export (docs/IMPORT-EXPORT.md, section 12): the note's body, byte for byte, without Postapad's
// frontmatter, so the file can go back to Flagmark. One file per note.
import { parseNote, splitNoteSource } from "../../format/parse";
import { countLoss, encodeUtf8 } from "../common";
import type { ExportNote, ExportResult, Exporter, LossKind } from "../types";
import { FLAGMARK_SHA_KEY } from "./review";

/** Frontmatter keys that only describe the import (or that Postapad needs); not counted as dropped. */
const BOOKKEEPING: ReadonlySet<string> = new Set([
  "id",
  "created",
  "updated",
  "postapad",
  "title",
  "source",
  FLAGMARK_SHA_KEY,
]);

function exportFlagmark(notes: readonly ExportNote[]): ExportResult {
  const lossy: Partial<Record<LossKind, number>> = {};
  const files = notes.map((n) => {
    const meta = parseNote(n.text).metadata;
    const keys = [...Object.keys(meta.known), ...meta.unknownKeys].filter(
      (k) => !BOOKKEEPING.has(k),
    );
    countLoss(lossy, "metadata-dropped", keys.length);
    return { path: n.fileName, bytes: encodeUtf8(splitNoteSource(n.text).body) };
  });
  return { files, lossy };
}

export const flagmarkExporter: Exporter = {
  app: "flagmark",
  implemented: true,
  export: exportFlagmark,
};
