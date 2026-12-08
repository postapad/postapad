// Helpers every converter shares (docs/IMPORT-EXPORT.md, Common rules). Pure: no DOM, no Node.
import { createNoteText, type NewNoteMetadata } from "../format/edit";
import { formatDateTime } from "../format/datetime";
import { collisionKey, resolveCollision } from "../format/filename";
import { formatYamlString } from "../format/yaml";
import type { ExtraKey, ExtraValue, InteropApp, LossKind } from "./types";

/** Top-level group every import lands in. Fixed English: group names are vault data, not UI text. */
export const IMPORT_ROOT_GROUP = "Imported";

/** Name of each app in the import group (`Imported/<label> <date>`). Fixed English. */
export const IMPORT_APP_LABELS: Readonly<Record<InteropApp, string>> = {
  obsidian: "Obsidian",
  notion: "Notion",
  enex: "Evernote",
  keep: "Google Keep",
  markdown: "Markdown",
  flagmark: "Flagmark",
};

/** Prefix of the frontmatter keys that keep unmapped source fields. */
export const EXTRA_KEY_PREFIX: Readonly<Record<InteropApp, string>> = {
  obsidian: "obsidian",
  notion: "notion",
  enex: "enex",
  keep: "keep",
  markdown: "markdown",
  flagmark: "flagmark",
};

export class InteropNotImplementedError extends Error {
  constructor(readonly what: string) {
    super(`${what} is not implemented yet`);
    this.name = "InteropNotImplementedError";
  }
}

/** `YYYY-MM-DD` of `now` at `offsetMinutes`. */
export function importDate(now: number, offsetMinutes: number): string {
  return formatDateTime(now, offsetMinutes).slice(0, 10);
}

/**
 * The group a new import goes to: `Imported/<label> <YYYY-MM-DD>`, with ` (2)`, ` (3)`, ... when a
 * group of that name already exists (compared with the collision rule, FORMAT.md 5.3).
 * `existingGroups` are full group paths.
 */
export function importGroupName(
  app: InteropApp,
  now: number,
  offsetMinutes: number,
  existingGroups: Iterable<string>,
): string {
  const prefix = `${IMPORT_ROOT_GROUP}/`;
  const siblings: string[] = [];
  for (const g of existingGroups) {
    if (collisionKey(g.slice(0, prefix.length)) !== collisionKey(prefix)) continue;
    const rest = g.slice(prefix.length);
    const first = rest.split("/")[0];
    if (first !== undefined && first !== "") siblings.push(first);
  }
  const name = resolveCollision(
    `${IMPORT_APP_LABELS[app]} ${importDate(now, offsetMinutes)}`,
    siblings,
  );
  return prefix + name;
}

/**
 * Frontmatter key for an unmapped source field: `<app>-<slug>`. The slug is the field name after
 * NFC, lower-cased, each run of characters that are not letters or digits replaced by one `-`,
 * `-` trimmed at both ends; empty gives `field`. A key already in `used` gets `-2`, `-3`, ...
 * The returned key is added to `used`.
 */
export function extraKey(app: InteropApp, name: string, used: Set<string>): string {
  const slug = name
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  const base = `${EXTRA_KEY_PREFIX[app]}-${slug === "" ? "field" : slug}`;
  let key = base;
  for (let n = 2; used.has(key); n++) key = `${base}-${String(n)}`;
  used.add(key);
  return key;
}

function formatExtraValue(value: ExtraValue): string {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return formatYamlString(value);
  return `[${value.map((v) => formatYamlString(v, true)).join(", ")}]`;
}

/**
 * Text of a converted note: `createNoteText` (known keys in canonical order, defaults left out,
 * `postapad: 1` last), with each extra key inserted, in the given order, right before the
 * `postapad` line. Strings follow the quoting rules of FORMAT.md 3.4, lists are flow style like
 * `topics`, booleans plain. The body is written verbatim.
 */
export function buildNoteText(
  meta: NewNoteMetadata,
  extra: readonly ExtraKey[],
  body: string,
): string {
  const text = createNoteText(meta, body);
  if (extra.length === 0) return text;
  const lines = extra.map((e) => `${e.key}: ${formatExtraValue(e.value)}\n`).join("");
  const at = text.indexOf("\npostapad: ") + 1;
  return text.slice(0, at) + lines + text.slice(at);
}

/** Adds one to a loss counter. */
export function countLoss(lossy: Partial<Record<LossKind, number>>, kind: LossKind, n = 1): void {
  if (n > 0) lossy[kind] = (lossy[kind] ?? 0) + n;
}

/**
 * Strict UTF-8 decoding without TextDecoder (core has no DOM or Node APIs). A BOM is kept as
 * U+FEFF. Returns `null` for invalid UTF-8 (overlong forms, surrogates, values past U+10FFFF,
 * truncated sequences).
 */
export function decodeUtf8(bytes: Uint8Array): string | null {
  const parts: string[] = [];
  let units: number[] = [];
  for (let i = 0; i < bytes.length;) {
    const b0 = bytes[i] ?? 0;
    let cp: number;
    let len: number;
    if (b0 < 0x80) {
      cp = b0;
      len = 1;
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      cp = b0 & 0x1f;
      len = 2;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      cp = b0 & 0x0f;
      len = 3;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      cp = b0 & 0x07;
      len = 4;
    } else return null;
    if (i + len > bytes.length) return null;
    for (let k = 1; k < len; k++) {
      const b = bytes[i + k] ?? 0;
      if ((b & 0xc0) !== 0x80) return null;
      cp = (cp << 6) | (b & 0x3f);
    }
    if (
      (len === 3 && (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff))) ||
      (len === 4 && (cp < 0x10000 || cp > 0x10ffff))
    )
      return null;
    if (cp >= 0x10000) {
      const c = cp - 0x10000;
      units.push(0xd800 + (c >> 10), 0xdc00 + (c & 0x3ff));
    } else units.push(cp);
    i += len;
    if (units.length >= 8192) {
      parts.push(String.fromCharCode(...units));
      units = [];
    }
  }
  parts.push(String.fromCharCode(...units));
  return parts.join("");
}

/** UTF-8 encoding without TextEncoder. An unpaired surrogate is written as U+FFFD. */
export function encodeUtf8(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
        i++;
      } else cp = 0xfffd;
    } else if (cp >= 0xdc00 && cp <= 0xdfff) cp = 0xfffd;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000)
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
  }
  return Uint8Array.from(out);
}
