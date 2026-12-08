// Notion import (docs/IMPORT-EXPORT.md, Notion): "Markdown & CSV" export to notes.
import type { Importer } from "../types";
import { convertNotion } from "./convert";

export const notionImporter: Importer = {
  app: "notion",
  implemented: true,
  convert: convertNotion,
};
