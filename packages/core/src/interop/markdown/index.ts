// Markdown folder import (docs/IMPORT-EXPORT.md, section 9): `.md`, `.markdown`, `.txt` files in folders
// (Joplin "Markdown + Front Matter", Bear, Logseq pages and similar).
import type { Importer } from "../types";
import { convertFolder, type FolderMode } from "./folder";

const MODE: FolderMode = {
  app: "markdown",
  isNote: (path) => /\.(md|markdown|txt)$/iu.test(path),
  obsidian: false,
  keepIdNotesVerbatim: true,
};

export const markdownImporter: Importer = {
  app: "markdown",
  implemented: true,
  convert: (files, ctx) => convertFolder(files, ctx, MODE),
};
