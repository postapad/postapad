// Note file parse / serialize (FORMAT.md §2–§3, §7). Parsing never changes text:
// `serializeNote(parseNote(f).source) === f` for every string `f` (§2.3).
// Pure TypeScript: no DOM, Node or Electron APIs.

import { BOM, DATE_TIME_PATTERN, FORMAT_VERSION, NOTE_KEYS } from "./constants";
import { firstLineEnding, hasFinalLineEnding, splitLines, trimWhitespace } from "./lines";
import type {
  FrontmatterSource,
  FrontmatterState,
  KnownMetadata,
  LineEnding,
  NoteKey,
  NoteMetadata,
  NoteSource,
  ReadOnlyReason,
  Ulid,
} from "./types";
import { isUlid } from "./ulid";
import { parseYamlDocument, resolveScalar, type YamlEntry, type YamlNode } from "./yaml";

/** One top-level frontmatter key with its line extent (§3.4). */
export interface FrontmatterEntry {
  /** Decoded key. */
  readonly key: string;
  /** Key exactly as written, without the `:`. */
  readonly keyRaw: string;
  /** Text after `:` on the key line, without line ending. */
  readonly rest: string;
  /** Number of lines of the extent (key line + value lines). */
  readonly lineCount: number;
  /** UTF-16 offset in the note text of the key line start. */
  readonly from: number;
  /** UTF-16 offset in the note text after the last extent line's line ending. */
  readonly to: number;
  /** Line ending of the last extent line. */
  readonly eol: LineEnding;
  /** Parsed value (structure only; nested mappings list their keys). */
  readonly value: YamlNode;
}

/** Result of `parseNote`. */
export interface ParsedNote {
  /** Exact segments; `serializeNote(source)` gives the input back. */
  readonly source: NoteSource;
  readonly metadata: NoteMetadata;
  /** Top-level keys in file order; empty unless the frontmatter is valid. */
  readonly entries: readonly FrontmatterEntry[];
  /** Valid `id`, or `null` for an unadopted note (§4). */
  readonly id: Ulid | null;
  /** First line ending of the file, LF if none: used for inserted lines (§2.2). */
  readonly lineEnding: LineEnding;
  /** Whether the file ends with a line ending. */
  readonly finalNewline: boolean;
  /** Set when the note must never be rewritten (§7). */
  readonly readOnly: ReadOnlyReason | null;
}

const DELIMITER_LINE = /^---[ \t]*$/;

/** Splits a note text into BOM, frontmatter block and body (§2, §3.1). */
export function splitNoteSource(text: string): NoteSource {
  const bom = text.startsWith(BOM) ? BOM : "";
  const rest = text.slice(bom.length);
  const lines = splitLines(rest);
  const first = lines[0];
  if (first && first.eol !== "" && DELIMITER_LINE.test(first.text)) {
    for (let k = 1; k < lines.length; k++) {
      const line = lines[k]!;
      if (!DELIMITER_LINE.test(line.text)) continue;
      const open = first.text + first.eol;
      const close = line.text + line.eol;
      const frontmatter: FrontmatterSource = {
        open,
        yaml: rest.slice(open.length, line.start),
        close,
      };
      return { bom, frontmatter, body: rest.slice(line.start + close.length) };
    }
  }
  return { bom, frontmatter: null, body: rest };
}

/** Joins the segments back into the note text (§2.3). */
export function serializeNote(source: NoteSource): string {
  const fm = source.frontmatter;
  return source.bom + (fm ? fm.open + fm.yaml + fm.close : "") + source.body;
}

/** Note text with the body replaced; BOM and frontmatter bytes are kept. */
export function replaceBody(source: NoteSource, body: string): string {
  return serializeNote({ ...source, body });
}

/**
 * Topic comparison key (§3.3): trimmed (whitespace per Terms), NFC, case-folded. Two topics are the
 * same topic when their keys are equal.
 */
export function topicKey(topic: string): string {
  return trimWhitespace(topic).normalize("NFC").toUpperCase().toLowerCase();
}

/** Trimmed topics without empty strings and duplicates; the first spelling wins (§3.3). */
export function normalizeTopics(topics: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of topics) {
    const k = topicKey(t);
    if (k === "" || seen.has(k)) continue;
    seen.add(k);
    out.push(trimWhitespace(t));
  }
  return out;
}

type Validated = { ok: true; value: unknown } | { ok: false };

const INVALID: Validated = { ok: false };

function str(node: YamlNode): string | null {
  const v = resolveScalar(node);
  return v?.type === "str" ? v.value : null;
}

function validateKnown(key: NoteKey, node: YamlNode): Validated {
  switch (key) {
    case "id": {
      // Any scalar whose text is a ULID: a plain all-digit ULID would resolve to a number.
      return node.kind === "scalar" && isUlid(node.text) ? { ok: true, value: node.text } : INVALID;
    }
    case "created":
    case "updated": {
      const s = str(node);
      return s !== null && DATE_TIME_PATTERN.test(s) ? { ok: true, value: s } : INVALID;
    }
    case "title":
    case "color":
    case "shape":
    case "source": {
      const s = str(node);
      return s !== null ? { ok: true, value: s } : INVALID;
    }
    case "topics": {
      if (node.kind !== "seq") return INVALID;
      const items: string[] = [];
      for (const item of node.items) {
        const s = str(item);
        if (s === null) return INVALID;
        items.push(s);
      }
      return { ok: true, value: normalizeTopics(items) };
    }
    case "code": {
      const v = resolveScalar(node);
      if (v?.type === "bool" || v?.type === "str") return { ok: true, value: v.value };
      return INVALID;
    }
    case "pinned":
    case "archived": {
      const v = resolveScalar(node);
      return v?.type === "bool" ? { ok: true, value: v.value } : INVALID;
    }
    case "postapad": {
      const v = resolveScalar(node);
      return v?.type === "int" && v.value >= 1 && Number.isSafeInteger(v.value)
        ? { ok: true, value: v.value }
        : INVALID;
    }
  }
}

const KNOWN = new Set<string>(NOTE_KEYS);

function isNoteKey(key: string): key is NoteKey {
  return KNOWN.has(key);
}

/** Parses a decoded note text. Never throws; never changes the text. */
export function parseNote(text: string): ParsedNote {
  const source = splitNoteSource(text);
  const lineEnding = firstLineEnding(text);
  const finalNewline = hasFinalLineEnding(text);
  const fm = source.frontmatter;
  const absent: NoteMetadata = {
    state: fm ? "invalid" : "none",
    known: {},
    invalidKeys: [],
    unknownKeys: [],
  };
  const base = { source, entries: [], id: null, lineEnding, finalNewline, readOnly: null };
  if (!fm) return { ...base, metadata: { ...absent, state: "none" } };

  const yamlLines = splitLines(fm.yaml);
  const doc = parseYamlDocument(yamlLines.map((l) => l.text));
  if (!doc.ok) return { ...base, metadata: absent };

  const yamlStart = source.bom.length + fm.open.length;
  const entries = doc.entries.map((e: YamlEntry): FrontmatterEntry => {
    const lastLine = yamlLines[e.line + e.lineCount - 1]!;
    return {
      key: e.key,
      keyRaw: e.keyRaw,
      rest: e.rest,
      lineCount: e.lineCount,
      from: yamlStart + yamlLines[e.line]!.start,
      to: yamlStart + lastLine.start + lastLine.text.length + lastLine.eol.length,
      eol: lastLine.eol === "" ? lineEnding : lastLine.eol,
      value: e.value,
    };
  });

  const known: Record<string, unknown> = {};
  const invalidKeys: NoteKey[] = [];
  const unknownKeys: string[] = [];
  let versionOk = true;
  for (const e of doc.entries) {
    if (!isNoteKey(e.key)) {
      unknownKeys.push(e.key);
      continue;
    }
    const v = validateKnown(e.key, e.value);
    if (v.ok) known[e.key] = v.value;
    else invalidKeys.push(e.key);
    if (e.key === "postapad" && (!v.ok || (v.value as number) > FORMAT_VERSION)) versionOk = false;
  }

  const state: FrontmatterState = "valid";
  const metadata: NoteMetadata = {
    state,
    known: known as KnownMetadata,
    invalidKeys,
    unknownKeys,
  };
  return {
    ...base,
    metadata,
    entries,
    id: (known.id as Ulid | undefined) ?? null,
    readOnly: versionOk ? null : "unsupported-version",
  };
}
