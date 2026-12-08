// Contract of the import/export converters for other note apps (docs/IMPORT-EXPORT.md). Pure data types:
// converters take file bytes and give complete Postapad note texts; storing them is the app's job.
import type { Ulid } from "../format/types";

/** Apps with a converter. `markdown` is any folder of Markdown files (Joplin, Bear, Logseq pages, ...). */
export type InteropApp = "obsidian" | "notion" | "enex" | "keep" | "markdown" | "flagmark";

/** Apps Postapad exports to. */
export type ExportApp = "obsidian" | "enex" | "flagmark";

/** One input file. Archives are already unpacked by the caller (nested `.zip` entries one level deep). */
export interface SourceFile {
  /** Path inside the archive or picked folder, `/` separated, no leading `/`, as written in the source. */
  readonly path: string;
  readonly bytes: Uint8Array;
  /** Last-modified time in ms since the epoch, when the source has one. */
  readonly lastModified?: number;
}

export interface ConvertContext {
  /** Import time in ms since the epoch: `updated` of built notes, fallback for missing times. */
  readonly now: number;
  /** Offset written in date-times, minutes east of UTC (FORMAT.md 3.3). */
  readonly offsetMinutes: number;
  /** Id of the next new note. Called once per note, in the converter's documented order. */
  readonly newId: () => Ulid;
  /**
   * Notion only: the database column that becomes `due`. `undefined` = the default rule
   * (docs/IMPORT-EXPORT.md, Notion dates), `null` = no column, a string = that column's header.
   */
  readonly notionDueColumn?: string | null;
}

export interface ConvertedAttachment {
  /** Valid attachment name (FORMAT.md 6.5), unique per note after the collision rule. */
  readonly name: string;
  readonly bytes: Uint8Array;
  /** Input file (or ENEX resource, `<file>#resource-<n>`) it came from. */
  readonly sourcePath: string;
}

export interface ConvertedNote {
  /** Upper-case ULID, the same as the `id` key of `text`. */
  readonly id: Ulid;
  /** Input file the note came from (ENEX: `<file>#note-<n>`, 1-based; Notion CSV row: `<csv>#row-<n>`). */
  readonly sourcePath: string;
  /** Group relative to the import group, `/` separated, `""` for the import group itself. */
  readonly group: string;
  /** Complete note file text: adopted (id, created, updated, postapad), every byte decided by the converter. */
  readonly text: string;
  /** Store the note in the trash (Google Keep notes that were in Keep's trash). */
  readonly trashed: boolean;
  readonly attachments: readonly ConvertedAttachment[];
}

/**
 * Lossy or notable things, counted for the preview dialog. Codes, never UI text (the app translates).
 * See docs/IMPORT-EXPORT.md, Report codes.
 */
export type LossKind =
  | "formatting-dropped"
  | "unknown-element"
  | "table-flattened"
  | "encrypted-section"
  | "evernote-link"
  | "application-data"
  | "missing-attachment"
  | "unreferenced-attachment"
  | "attachment-duplicated"
  | "embed-rewritten"
  | "image-link-kept"
  | "invalid-date"
  | "notion-relation-as-text"
  | "notion-link-unresolved"
  | "metadata-in-report"
  | "labels-as-text"
  | "dates-as-text"
  | "note-links-as-text"
  | "metadata-dropped";

export type SkipReason =
  | "ignored-folder"
  | "html-twin"
  | "unsupported-type"
  | "invalid-utf8"
  | "invalid-json"
  | "invalid-xml"
  | "invalid-frontmatter"
  | "not-a-review"
  | "too-large";

export interface SkippedFile {
  readonly path: string;
  readonly reason: SkipReason;
}

/** Source metadata that is not a scalar or a list of strings: shown in the report, not stored. */
export interface ReportedField {
  readonly noteId: Ulid;
  /** The `<app>-<name>` key it would have had. */
  readonly key: string;
  /** Compact JSON of the value. */
  readonly value: string;
}

export interface ConvertReport {
  readonly lossy: Readonly<Partial<Record<LossKind, number>>>;
  readonly skipped: readonly SkippedFile[];
  readonly fields: readonly ReportedField[];
}

export interface ConvertResult {
  readonly notes: readonly ConvertedNote[];
  readonly report: ConvertReport;
}

export interface Importer {
  readonly app: InteropApp;
  /** False while the converter is a stub: `convert` throws `InteropNotImplementedError`. */
  readonly implemented: boolean;
  convert(files: readonly SourceFile[], ctx: ConvertContext): ConvertResult;
}

/** One note to export, as stored. */
export interface ExportNote {
  readonly id: Ulid;
  /** Group path, `""` at the root. */
  readonly group: string;
  /** Its file name in the vault (FORMAT.md 5.3), `.md` included. */
  readonly fileName: string;
  readonly text: string;
  readonly attachments: readonly { readonly name: string; readonly bytes: Uint8Array }[];
}

export interface ExportContext {
  readonly now: number;
  readonly offsetMinutes: number;
}

export interface ExportedFile {
  /** Path in the archive (Obsidian) or the single file name (ENEX), `/` separated. */
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface ExportResult {
  readonly files: readonly ExportedFile[];
  readonly lossy: Readonly<Partial<Record<LossKind, number>>>;
}

export interface Exporter {
  readonly app: ExportApp;
  readonly implemented: boolean;
  export(notes: readonly ExportNote[], ctx: ExportContext): ExportResult;
}

/** A value an unmapped source field is stored as (`<app>-<name>` key). */
export type ExtraValue = string | boolean | readonly string[];

export interface ExtraKey {
  readonly key: string;
  readonly value: ExtraValue;
}

/** Token of the markup tokenizer (ENML, HTML fragments). Text and attribute values are entity-decoded. */
export type MarkupToken =
  | {
      readonly kind: "start";
      /** Lower-case element name. */
      readonly name: string;
      readonly attrs: readonly (readonly [name: string, value: string])[];
      readonly selfClosing: boolean;
    }
  | { readonly kind: "end"; readonly name: string }
  | { readonly kind: "text"; readonly text: string }
  /** CDATA section, raw. */
  | { readonly kind: "cdata"; readonly text: string };
