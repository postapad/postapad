// Import from and export to other note apps (docs/IMPORT-EXPORT.md). Converters are pure: file bytes in,
// complete note texts out; the app stores them through its import plan into a new import group.
import { enexExporter, enexImporter } from "./enex/index";
import { flagmarkExporter, flagmarkImporter } from "./flagmark/index";
import { keepImporter } from "./keep/index";
import { markdownImporter } from "./markdown/index";
import { notionImporter } from "./notion/index";
import { obsidianExporter, obsidianImporter } from "./obsidian/index";
import type { ExportApp, Exporter, Importer, InteropApp } from "./types";

export type * from "./types";
export {
  EXTRA_KEY_PREFIX,
  IMPORT_APP_LABELS,
  IMPORT_ROOT_GROUP,
  InteropNotImplementedError,
  buildNoteText,
  countLoss,
  decodeUtf8,
  encodeUtf8,
  extraKey,
  importDate,
  importGroupName,
} from "./common";
export {
  FLAGMARK_SHA_KEY,
  FLAGMARK_TITLE_PREFIX,
  FLAGMARK_URL,
  flagmarkShaOfNote,
  flagmarkTitle,
  parseFlagmarkHeader,
  type FlagmarkHeader,
} from "./flagmark/index";
export { MAX_ENEX_BYTES, md5Hex, mimeForName, tokenizeMarkup } from "./enex/index";

export const IMPORTERS: Readonly<Record<InteropApp, Importer>> = {
  obsidian: obsidianImporter,
  notion: notionImporter,
  enex: enexImporter,
  keep: keepImporter,
  markdown: markdownImporter,
  flagmark: flagmarkImporter,
};

export const EXPORTERS: Readonly<Record<ExportApp, Exporter>> = {
  obsidian: obsidianExporter,
  enex: enexExporter,
  flagmark: flagmarkExporter,
};
