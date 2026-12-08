// Flagmark review import (docs/IMPORT-EXPORT.md, section 12): one `.md` file whose first line is a review header
// becomes one note. The file's text is the body, byte for byte; adopting adds frontmatter only.
import { formatDateTime } from "../../format/datetime";
import type { Ulid } from "../../format/types";
import { buildNoteText, decodeUtf8, extraKey } from "../common";
import type { ConvertedNote, ConvertResult, Importer, SkippedFile, SourceFile } from "../types";
import { FLAGMARK_SHA_KEY, flagmarkTitle, parseFlagmarkHeader } from "./review";

const MAX_FILE_BYTES = 64 * 1024 * 1024;
const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const baseOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

export const flagmarkImporter: Importer = {
  app: "flagmark",
  implemented: true,
  convert(files, ctx): ConvertResult {
    const notes: ConvertedNote[] = [];
    const skipped: SkippedFile[] = [];
    const sorted = [...files].sort((a, b) => compareCodeUnits(a.path, b.path));
    for (const file of sorted) {
      if (!/\.(md|markdown|txt)$/iu.test(file.path)) {
        skipped.push({ path: file.path, reason: "unsupported-type" });
        continue;
      }
      if (file.bytes.length > MAX_FILE_BYTES) {
        skipped.push({ path: file.path, reason: "too-large" });
        continue;
      }
      const body = decodeUtf8(file.bytes);
      if (body === null) {
        skipped.push({ path: file.path, reason: "invalid-utf8" });
        continue;
      }
      const header = parseFlagmarkHeader(body);
      if (header === null) {
        skipped.push({ path: file.path, reason: "not-a-review" });
        continue;
      }
      notes.push(build(file, body, header.pdf, header.sha, ctx));
    }
    return { notes, report: { lossy: {}, skipped, fields: [] } };
  },
};

function build(
  file: SourceFile,
  body: string,
  pdf: string,
  sha: string,
  ctx: Parameters<Importer["convert"]>[1],
): ConvertedNote {
  const id: Ulid = ctx.newId();
  const when = formatDateTime(file.lastModified ?? ctx.now, ctx.offsetMinutes);
  const key = extraKey("flagmark", "sha256", new Set());
  return {
    id,
    sourcePath: file.path,
    group: "",
    text: buildNoteText(
      { id, created: when, updated: when, title: flagmarkTitle(pdf), source: baseOf(file.path) },
      [{ key: key === "flagmark-sha256" ? FLAGMARK_SHA_KEY : key, value: sha }],
      body,
    ),
    trashed: false,
    attachments: [],
  };
}
