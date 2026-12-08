// Materialization of a live note (docs/SYNC.md section 4): the stored prefix the lineage started from, the
// frontmatter key map and the body text joined back into the exact file text. Pure string functions: no Yjs,
// no DOM, Node or Electron APIs. Every hub (TypeScript and Rust) must produce the same bytes.

import { NOTE_KEYS, parseNote, splitNoteSource } from "@postapad/core";

/** Frontmatter key → raw entry extent (key line through its last value line, line ending included). */
export type FmMap = ReadonlyMap<string, string>;

/** Splits stored text into the prefix (BOM + frontmatter block) and the body after it (docs/SYNC.md 4.1). */
export function splitPrefix(text: string): { prefix: string; body: string } {
  const { body } = splitNoteSource(text);
  return { prefix: text.slice(0, text.length - body.length), body };
}

const FIRST_EOL = /\r\n|\r|\n/;

/** First line ending in `text`, or `null` when it has none. */
function firstEol(text: string): string | null {
  return FIRST_EOL.exec(text)?.[0] ?? null;
}

function endsWithEol(text: string): boolean {
  const c = text.charCodeAt(text.length - 1);
  return c === 0x0a || c === 0x0d;
}

/**
 * The prefix as an editor shows it above a non-empty body: a closing `---` written without a line break gets the
 * prefix's first line ending, so the body starts on its own line.
 */
export function editorPrefix(prefix: string): string {
  if (prefix === "" || endsWithEol(prefix)) return prefix;
  const eol = firstEol(prefix);
  return eol === null ? prefix : prefix + eol;
}

/** Stored prefix + body: an empty body adds nothing, a non-empty body never joins a closing `---`. */
export function joinNote(prefix: string, body: string): string {
  return body === "" ? prefix : editorPrefix(prefix) + body;
}

/** One frontmatter entry of a prefix: its decoded key and exact extent. */
interface PrefixEntry {
  readonly key: string;
  readonly from: number;
  readonly to: number;
}

/** A parsed prefix. `invalid` covers a block the format reader rejects (including duplicate keys). */
type PrefixShape =
  | { readonly kind: "none" }
  | { readonly kind: "invalid" }
  | {
      readonly kind: "valid";
      readonly yamlStart: number;
      readonly entries: readonly PrefixEntry[];
    };

function shapeOf(prefix: string): PrefixShape {
  const note = parseNote(prefix);
  if (note.metadata.state === "none") return { kind: "none" };
  if (note.metadata.state === "invalid") return { kind: "invalid" };
  const fm = note.source.frontmatter!;
  const keys = new Set<string>();
  for (const e of note.entries) {
    if (keys.has(e.key)) return { kind: "invalid" };
    keys.add(e.key);
  }
  return {
    kind: "valid",
    yamlStart: note.source.bom.length + fm.open.length,
    entries: note.entries.map((e) => ({ key: e.key, from: e.from, to: e.to })),
  };
}

/**
 * The key map of a prefix (raw extents in file order), or `null` when the prefix has an invalid frontmatter block.
 * A prefix without a block has an empty map.
 */
export function fmOfPrefix(prefix: string): Map<string, string> | null {
  const shape = shapeOf(prefix);
  if (shape.kind === "invalid") return null;
  const out = new Map<string, string>();
  if (shape.kind === "valid")
    for (const e of shape.entries) out.set(e.key, prefix.slice(e.from, e.to));
  return out;
}

const KNOWN_RANK = new Map<string, number>(NOTE_KEYS.map((k, i) => [k, i]));

/** Order of keys added by `fm` (docs/SYNC.md 4.3): known keys in canonical order, then others by code unit. */
export function compareNewKeys(a: string, b: string): number {
  const ra = KNOWN_RANK.get(a);
  const rb = KNOWN_RANK.get(b);
  if (ra !== undefined && rb !== undefined) return ra - rb;
  if (ra !== undefined) return -1;
  if (rb !== undefined) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

type Item = { readonly gap: string } | { readonly key: string; readonly raw: string };

/**
 * The prefix for key map `fm` over the lineage's start prefix `prefix0` (docs/SYNC.md 4.3). Keys equal to the
 * start prefix stay byte-exact; a changed key replaces its extent in place, a missing key removes its extent,
 * a new key is inserted after the closest preceding present known key (canonical order), else at the top of
 * the block; unknown new keys go after the last entry. An invalid start block ignores `fm`.
 */
export function materializePrefix(prefix0: string, fm: FmMap): string {
  const shape = shapeOf(prefix0);
  if (shape.kind === "invalid") return prefix0;
  const added = [...fm.keys()].filter(
    (k) => shape.kind === "none" || !shape.entries.some((e) => e.key === k),
  );
  added.sort(compareNewKeys);
  if (shape.kind === "none") {
    if (added.length === 0) return prefix0;
    const eol = firstEol(fm.get(added[0]!)!) ?? "\n";
    const raws = added.map((k) => withEol(fm.get(k)!, eol));
    return `${prefix0}---${eol}${raws.join("")}---${eol}`;
  }
  const eol = firstEol(prefix0) ?? "\n";
  const items: Item[] = [];
  let pos = shape.yamlStart;
  for (const e of shape.entries) {
    items.push({ gap: prefix0.slice(pos, e.from) });
    const raw = fm.get(e.key);
    if (raw !== undefined) items.push({ key: e.key, raw: withEol(raw, eol) });
    pos = e.to;
  }
  const tail = prefix0.slice(pos);
  const indexOfKey = (key: string): number =>
    items.findIndex((it) => "key" in it && it.key === key);
  for (const key of added) {
    const item: Item = { key, raw: withEol(fm.get(key)!, eol) };
    const rank = KNOWN_RANK.get(key);
    let at = 0;
    if (rank !== undefined) {
      for (let i = rank - 1; i >= 0; i--) {
        const found = indexOfKey(NOTE_KEYS[i]!);
        if (found >= 0) {
          at = found + 1;
          break;
        }
      }
    } else {
      for (let i = items.length - 1; i >= 0; i--) {
        if ("key" in items[i]!) {
          at = i + 1;
          break;
        }
      }
    }
    items.splice(at, 0, item);
  }
  const head = prefix0.slice(0, shape.yamlStart);
  return head + items.map((it) => ("gap" in it ? it.gap : it.raw)).join("") + tail;
}

function withEol(raw: string, eol: string): string {
  return raw === "" || endsWithEol(raw) ? raw : raw + eol;
}

/**
 * The key map that materializes to exactly `prefix` over `prefix0`, or `null` when the change cannot be expressed
 * per key (different BOM, comments, key order, an invalid block, ...). docs/SYNC.md 4.4.
 */
export function fmForPrefix(prefix0: string, prefix: string): Map<string, string> | null {
  const start = fmOfPrefix(prefix0);
  if (start === null) return prefix === prefix0 ? new Map() : null;
  const candidate = fmOfPrefix(prefix);
  if (candidate === null) return null;
  return materializePrefix(prefix0, candidate) === prefix ? candidate : null;
}

/**
 * Whether `raw` is a well-formed value for frontmatter key `key`: exactly one entry with that key whose extent is
 * all of `raw`, ending with a line ending (docs/SYNC.md 4.2).
 */
export function isValidFmRaw(key: string, raw: string): boolean {
  if (!endsWithEol(raw)) return false;
  const note = parseNote(`---\n${raw}---\n`);
  if (note.metadata.state !== "valid" || note.entries.length !== 1) return false;
  const e = note.entries[0]!;
  return e.key === key && e.from === 4 && e.to === 4 + raw.length;
}

/** The note text for a start prefix, key map and body (docs/SYNC.md 4.1). */
export function materializeText(prefix0: string, fm: FmMap, body: string): string {
  return joinNote(materializePrefix(prefix0, fm), body);
}

/** Number of lone surrogates plus U+FFFD in `text` (docs/SYNC.md 5.4). */
export function countBrokenChars(text: string): { lone: number; replacement: number } {
  let lone = 0;
  let replacement = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0xfffd) replacement++;
    else if (c >= 0xd800 && c <= 0xdbff) {
      const n = text.charCodeAt(i + 1);
      if (n >= 0xdc00 && n <= 0xdfff) i++;
      else lone++;
    } else if (c >= 0xdc00 && c <= 0xdfff) lone++;
  }
  return { lone, replacement };
}
