// Evernote ENEX import and export (docs/IMPORT-EXPORT.md, Evernote ENEX and ENEX export). The markup
// tokenizer and MD5 are shared helpers of the converters.
import type { Exporter, Importer } from "../types";
import { exportEnex } from "./export";
import { convertEnex } from "./import";

export const enexImporter: Importer = {
  app: "enex",
  implemented: true,
  convert: convertEnex,
};

export const enexExporter: Exporter = {
  app: "enex",
  implemented: true,
  export: exportEnex,
};

export { md5Hex } from "./bytes";
export { mimeForName } from "./export";
export { MAX_ENEX_BYTES } from "./import";
export { tokenizeMarkup } from "./tokenizer";
