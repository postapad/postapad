// Types of the note model for file format v1 (docs/FORMAT.md).
// Types only: the parser/serializer is implemented separately.
// Pure TypeScript: no DOM, Node or Electron APIs.

import type { FILENAME_STRATEGIES, NOTE_COLORS, NOTE_KEYS, NOTE_SHAPES } from "./constants";

declare const ulidBrand: unique symbol;
/** A string that matched ULID_PATTERN. Compare case-insensitively (§4). */
export type Ulid = string & { readonly [ulidBrand]: true };

/** RFC 3339 date-time string with offset, kept as written (§3.3). */
export type DateTimeString = string;

/** `/`-separated path relative to the vault root, e.g. `work/Shopping ideas.md` (§5). */
export type VaultPath = string;

/** `/`-separated folder path relative to the vault root; `""` = no group (§5.2). */
export type GroupPath = string;

export type LineEnding = "\n" | "\r\n" | "\r";

export type NoteKey = (typeof NOTE_KEYS)[number];
export type NoteColor = (typeof NOTE_COLORS)[number];
export type NoteShape = (typeof NOTE_SHAPES)[number];
export type FilenameStrategy = (typeof FILENAME_STRATEGIES)[number];

/** `false`: normal note; `true`: monospace, no highlighting; string: language id (§3.3). */
export type CodeMode = boolean | string;

/**
 * Exact text segments of a note file. Invariant (round trip, §2.3):
 * `bom + (frontmatter ? frontmatter.open + frontmatter.yaml + frontmatter.close : "") + body`
 * equals the decoded file text.
 */
export interface NoteSource {
  /** `""` or BOM. */
  readonly bom: string;
  /** Present iff a frontmatter block was recognized (§3.1), valid or not. */
  readonly frontmatter: FrontmatterSource | null;
  /** Everything after the frontmatter block (or after the BOM when there is none). */
  readonly body: string;
}

export interface FrontmatterSource {
  /** Opening delimiter line including its line ending, e.g. `"---\r\n"`. */
  readonly open: string;
  /** Raw YAML text between the delimiter lines, including its line endings. */
  readonly yaml: string;
  /** Closing delimiter line including its line ending (may lack one at end of file). */
  readonly close: string;
}

/** §3.2: `none` = no block; `invalid` = block kept verbatim, metadata treated as absent. */
export type FrontmatterState = "none" | "valid" | "invalid";

/**
 * Typed view of the known keys (§3.3). A key is present only when its value
 * is valid; keys with invalid values are listed in `NoteMetadata.invalidKeys`.
 */
export interface KnownMetadata {
  readonly id?: Ulid;
  readonly created?: DateTimeString;
  readonly updated?: DateTimeString;
  readonly title?: string;
  readonly topics?: readonly string[];
  /**
   * Note-local label names as written, in file order (§3.3, §6.2), including entries that define no label;
   * `noteLocalLabels` gives the usable names.
   */
  readonly labels?: readonly string[];
  /** A date (`YYYY-MM-DD`) or a date-time, as written (§3.3, §6.7). */
  readonly start?: string;
  /** A date (`YYYY-MM-DD`) or a date-time, as written (§3.3, §6.7). */
  readonly due?: string;
  /** Any string is kept; names outside NOTE_COLORS display as the default. */
  readonly color?: NoteColor | (string & {});
  /** Any string is kept; names outside NOTE_SHAPES display as the default. */
  readonly shape?: NoteShape | (string & {});
  readonly code?: CodeMode;
  readonly pinned?: boolean;
  readonly archived?: boolean;
  /** This note is the overview page of the folder it is in (§3.3, §5.2). */
  readonly overview?: boolean;
  readonly source?: string;
  /** The AI chat this note was saved from (§3.3); compare with `sameUlid`. */
  readonly "ai-chat"?: Ulid;
  readonly postapad?: number;
}

export interface NoteMetadata {
  readonly state: FrontmatterState;
  readonly known: KnownMetadata;
  /** Known keys whose value has the wrong type; kept byte-exact, behave as absent. */
  readonly invalidKeys: readonly NoteKey[];
  /** Keys Postapad does not know, in file order; kept byte-exact. */
  readonly unknownKeys: readonly string[];
}

/** Why a note may not be written back (§2.1, §3.2, §7). */
export type ReadOnlyReason = "invalid-utf8" | "unsupported-version";

/** A note as the app sees it. `id === null` means unadopted (§4). */
export interface Note {
  readonly id: Ulid | null;
  readonly path: VaultPath;
  /** Derived from `path` (§5.2); never stored in the file. */
  readonly group: GroupPath;
  readonly source: NoteSource;
  readonly metadata: NoteMetadata;
  /** Line ending to use for inserted lines: the file's first one, else LF (§2.2). */
  readonly lineEnding: LineEnding;
  /** `null` when the note may be edited. */
  readonly readOnly: ReadOnlyReason | null;
}

/** Vault-level naming setting (§5.3). */
export interface FilenameSettings {
  readonly strategy: FilenameStrategy;
  readonly renameOnTitleChange: boolean;
}

/** One label occurrence in a body (§6.2). Offsets are UTF-16 indices into `body`. */
export interface LabelOccurrence {
  readonly name: string;
  readonly resolved: boolean;
  /** Start of `[`. */
  readonly from: number;
  /** End after `]`. */
  readonly to: number;
}
