// Obsidian import and export (docs/IMPORT-EXPORT.md, sections 3 and 7).
import { convertFolder, type FolderMode } from "../markdown/folder";
import type { Exporter, Importer } from "../types";
import { exportObsidian } from "./export";
import { restoreNotes } from "./restore";

const MODE: FolderMode = {
  app: "obsidian",
  isNote: (path) => /\.md$/iu.test(path),
  obsidian: true,
  keepIdNotesVerbatim: false,
};

export const obsidianImporter: Importer = {
  app: "obsidian",
  implemented: true,
  convert: (files, ctx) => convertFolder(files, ctx, MODE, restoreNotes(files)),
};

export const obsidianExporter: Exporter = {
  app: "obsidian",
  implemented: true,
  export: exportObsidian,
};
