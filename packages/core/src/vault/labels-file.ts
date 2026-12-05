// The vault's label definitions file `.postapad/labels.json` (docs/FORMAT.md §5.4).
// Reading never changes the file. Writing edits the previous text in place: unchanged entries,
// unknown members, spacing, key order and line endings keep their exact bytes; only the
// `labels` array is touched, and inside it only the entries and members that changed.
// Pure TypeScript: no DOM, Node or Electron APIs.

import { NOTE_COLORS, VAULT_META_DIR } from "../format/constants";
import { isWhitespace } from "../format/lines";
import {
  JsonSyntaxError,
  parseJsonWithSpans,
  type JsonArrayNode,
  type JsonMember,
  type JsonNode,
  type JsonObjectNode,
} from "./json";

/** File name inside `.postapad/`. */
export const LABELS_FILE_NAME = "labels.json";
/** Vault-relative path of the file. */
export const LABELS_FILE_PATH = `${VAULT_META_DIR}/${LABELS_FILE_NAME}`;
/** The `version` this implementation reads and writes. */
export const LABELS_FILE_VERSION = 1;
/** Hotkey slots 1..9. */
export const LABEL_SLOT_COUNT = 9;
/** Color shown for a label without a known color name. */
export const DEFAULT_LABEL_COLOR = "gray";

/** Colors a label may have: the note colors of FORMAT.md §3.6. */
export type LabelColorName = (typeof NOTE_COLORS)[number];

/** One element of `labels`, as written. */
export interface LabelsFileEntry {
  /** `name` exactly as written (not normalized). */
  readonly name: string;
  /** `color` when it is a string (also an unknown name); `null` when absent or not a string. */
  readonly color: string | null;
  /** `slot` when it is an integer 1..9 written without fraction or exponent; else `null`. */
  readonly slot: number | null;
  /** `false` when the entry defines no label (bad name, or a duplicate of an earlier name). */
  readonly usable: boolean;
}

export type LabelsFileError =
  "invalid-json" | "duplicate-key" | "not-an-object" | "invalid-version" | "invalid-labels";

export type LabelsFileParse =
  | {
      /** `valid`: this version. `unsupported-version`: a higher version; use read-only. */
      readonly status: "valid" | "unsupported-version";
      readonly version: number;
      readonly entries: readonly LabelsFileEntry[];
    }
  | { readonly status: "invalid"; readonly error: LabelsFileError; readonly message: string };

/** A label as the app uses it. */
export interface ResolvedLabel {
  /** NFC-normalized name; `[name]` in a note is this label (FORMAT.md §6.2). */
  readonly name: string;
  /** A known color name; `DEFAULT_LABEL_COLOR` when the file has none or an unknown one. */
  readonly color: LabelColorName;
  /** Hotkey slot 1..9, or `null`. */
  readonly slot: number | null;
  /** Index of the entry in the file's `labels` array. */
  readonly index: number;
}

/** What a write should make the `labels` array say, in order. */
export interface LabelsFileLabel {
  readonly name: string;
  /** `null` writes no `color` member (an existing non-string value is kept). */
  readonly color: string | null;
  /** `null` writes no `slot` member (an existing invalid value is kept). */
  readonly slot: number | null;
  /** Index of the entry of the previous text this label continues; omit for a new label. */
  readonly from?: number;
}

export class LabelsFileWriteError extends Error {
  override readonly name = "LabelsFileWriteError";
  constructor(
    readonly code: "read-only" | "invalid-input",
    message: string,
  ) {
    super(message);
  }
}

const COLORS = new Set<string>(NOTE_COLORS);
const NAME_FORBIDDEN = /[[\]\r\n]/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Why `name` (NFC) cannot be a label name, or `null`. */
export function labelNameProblem(name: string): "empty" | "invalid" | null {
  if (name === "") return "empty";
  if (isWhitespace(name[0]) || isWhitespace(name[name.length - 1])) {
    return [...name].every((c) => isWhitespace(c)) ? "empty" : "invalid";
  }
  if (NAME_FORBIDDEN.test(name) || LONE_SURROGATE.test(name)) return "invalid";
  return null;
}

const isPositiveIntegerText = (raw: string): boolean => /^[1-9][0-9]*$/.test(raw);

function member(obj: JsonObjectNode, key: string): JsonMember | undefined {
  return obj.members.find((m) => m.key === key);
}

interface Parsed {
  readonly text: string;
  readonly root: JsonObjectNode;
  readonly array: JsonArrayNode;
  readonly entries: readonly LabelsFileEntry[];
  readonly version: number;
}

type Inner = { ok: true; parsed: Parsed } | { ok: false; error: LabelsFileError; message: string };

function parseInner(text: string): Inner {
  let root: JsonNode;
  try {
    root = parseJsonWithSpans(text);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const dup = e instanceof JsonSyntaxError && message.startsWith("duplicate member name");
    return { ok: false, error: dup ? "duplicate-key" : "invalid-json", message };
  }
  if (root.type !== "object") {
    return { ok: false, error: "not-an-object", message: "The file is not a JSON object." };
  }
  const v = member(root, "version")?.value;
  if (!v || v.type !== "number" || !isPositiveIntegerText(text.slice(v.start, v.end))) {
    return {
      ok: false,
      error: "invalid-version",
      message: "`version` must be a positive integer.",
    };
  }
  const a = member(root, "labels")?.value;
  if (!a || a.type !== "array") {
    return { ok: false, error: "invalid-labels", message: "`labels` must be an array." };
  }
  const entries: LabelsFileEntry[] = [];
  const seen = new Set<string>();
  for (const [i, item] of a.items.entries()) {
    const nameNode = item.type === "object" ? member(item, "name")?.value : undefined;
    if (item.type !== "object" || !nameNode || nameNode.type !== "string") {
      return {
        ok: false,
        error: "invalid-labels",
        message: `labels[${i}] must be an object with a string \`name\`.`,
      };
    }
    const c = member(item, "color")?.value;
    const s = member(item, "slot")?.value;
    const slotText = s && s.type === "number" ? text.slice(s.start, s.end) : "";
    const key = nameNode.value.normalize("NFC");
    const usable = labelNameProblem(key) === null && !seen.has(key);
    if (usable) seen.add(key);
    entries.push({
      name: nameNode.value,
      color: c && c.type === "string" ? c.value : null,
      slot: /^[1-9]$/.test(slotText) ? Number(slotText) : null,
      usable,
    });
  }
  return { ok: true, parsed: { text, root, array: a, entries, version: v.value } };
}

/** Reads the text of `.postapad/labels.json`. Never throws. */
export function parseLabelsFile(text: string): LabelsFileParse {
  const r = parseInner(text);
  if (!r.ok) return { status: "invalid", error: r.error, message: r.message };
  const { version, entries } = r.parsed;
  return {
    status: version > LABELS_FILE_VERSION ? "unsupported-version" : "valid",
    version,
    entries,
  };
}

/**
 * The labels an app uses: usable entries in file order, names NFC-normalized, unknown colors
 * shown as the default, hotkey slots resolved. Explicit `slot` values are taken first (the first
 * entry claiming a slot wins); the other labels fill the free slots 1..9 in file order.
 */
export function resolveLabels(entries: readonly LabelsFileEntry[]): ResolvedLabel[] {
  const usable = entries.flatMap((e, index) => (e.usable ? [{ e, index }] : []));
  const taken = new Set<number>();
  const slots = usable.map(({ e }) => {
    if (e.slot === null || taken.has(e.slot)) return null;
    taken.add(e.slot);
    return e.slot;
  });
  let next = 1;
  for (let i = 0; i < slots.length; i++) {
    if (slots[i] !== null) continue;
    while (next <= LABEL_SLOT_COUNT && taken.has(next)) next++;
    if (next > LABEL_SLOT_COUNT) break;
    slots[i] = next;
    taken.add(next);
  }
  return usable.map(({ e, index }, i) => ({
    name: e.name.normalize("NFC"),
    color: (COLORS.has(e.color ?? "") ? e.color : DEFAULT_LABEL_COLOR) as LabelColorName,
    slot: slots[i]!,
    index,
  }));
}

// ---------------------------------------------------------------------------
// Writing

const json = (value: string | number): string => JSON.stringify(value);

function canonicalEntry(label: LabelsFileLabel): string {
  let out = `{ "name": ${json(label.name)}`;
  if (label.color !== null) out += `, "color": ${json(label.color)}`;
  if (label.slot !== null) out += `, "slot": ${json(label.slot)}`;
  return `${out} }`;
}

/** A new file in canonical form: LF line endings, two-space indent, final newline. */
export function createLabelsFile(labels: readonly LabelsFileLabel[]): string {
  checkLabels(labels, 0);
  const body =
    labels.length === 0
      ? "[]"
      : `[\n${labels.map((l) => `    ${canonicalEntry(l)}`).join(",\n")}\n  ]`;
  return `{\n  "version": ${LABELS_FILE_VERSION},\n  "labels": ${body}\n}\n`;
}

function checkLabels(labels: readonly LabelsFileLabel[], previousCount: number): void {
  const used = new Set<number>();
  for (const l of labels) {
    if (typeof l.name !== "string" || LONE_SURROGATE.test(l.name)) {
      throw new LabelsFileWriteError("invalid-input", "A label name must be a well-formed string.");
    }
    if (l.color !== null && (typeof l.color !== "string" || LONE_SURROGATE.test(l.color))) {
      throw new LabelsFileWriteError("invalid-input", "A color must be a string or null.");
    }
    if (l.slot !== null && !(Number.isInteger(l.slot) && l.slot >= 1 && l.slot <= 9)) {
      throw new LabelsFileWriteError("invalid-input", "A slot must be 1..9 or null.");
    }
    if (l.from !== undefined) {
      if (!Number.isInteger(l.from) || l.from < 0 || l.from >= previousCount || used.has(l.from)) {
        throw new LabelsFileWriteError("invalid-input", "Bad `from` index.");
      }
      used.add(l.from);
    }
  }
}

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

function applyEdits(text: string, base: number, edits: Edit[]): string {
  let out = text;
  for (const e of [...edits].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, e.start - base) + e.text + out.slice(e.end - base);
  }
  return out;
}

const KNOWN = ["name", "color", "slot"] as const;

/** The entry's source text with only the changed members rewritten. */
function editEntry(
  text: string,
  obj: JsonObjectNode,
  old: LabelsFileEntry,
  next: LabelsFileLabel,
): string {
  const edits: Edit[] = [];
  const members = obj.members;
  const sepBetween =
    members.length >= 2 ? text.slice(members[0]!.value.end, members[1]!.keyStart) : ", ";
  for (const [k, key] of KNOWN.entries()) {
    const want: string | number | null = next[key];
    const have: string | number | null = old[key];
    if (want === have) continue; // also keeps a value this version does not read (e.g. `"slot": "x"`)
    const at = members.findIndex((m) => m.key === key);
    if (want === null) {
      if (at < 0) continue;
      const m = members[at]!;
      if (at > 0) edits.push({ start: members[at - 1]!.value.end, end: m.value.end, text: "" });
      else if (members.length > 1)
        edits.push({ start: m.keyStart, end: members[1]!.keyStart, text: "" });
      else edits.push({ start: obj.start + 1, end: obj.end - 1, text: "" });
      continue;
    }
    if (at >= 0) {
      const m = members[at]!;
      edits.push({ start: m.value.start, end: m.value.end, text: json(want) });
      continue;
    }
    // Insert after the closest preceding known member (`name` always exists).
    let after: JsonMember | undefined;
    for (let j = k - 1; j >= 0 && !after; j--) after = members.find((m) => m.key === KNOWN[j]);
    const anchor = after ?? members[0]!;
    edits.push({
      start: anchor.value.end,
      end: anchor.value.end,
      text: `${sepBetween}${json(key)}${text.slice(anchor.keyEnd, anchor.value.start)}${json(want)}`,
    });
  }
  return applyEdits(text.slice(obj.start, obj.end), obj.start, edits);
}

function firstEol(text: string): string | null {
  const m = /\r\n|\n|\r/.exec(text);
  return m ? m[0] : null;
}

/** Layout of the array: text after `[`, between entries, before `]`. */
function arrayLayout(p: Parsed): { lead: string; sep: string; trail: string } {
  const { text, array, root } = p;
  const items = array.items;
  if (items.length > 0) {
    const lead = text.slice(array.start + 1, items[0]!.start);
    const trail = text.slice(items[items.length - 1]!.end, array.end - 1);
    const sep =
      items.length >= 2
        ? text.slice(items[0]!.end, items[1]!.start)
        : /[\r\n]/.test(lead)
          ? `,${lead}`
          : ", ";
    return { lead, sep, trail };
  }
  const eol = firstEol(text);
  if (eol === null) return { lead: "", sep: ", ", trail: "" };
  const keyStart = member(root, "labels")!.keyStart;
  const lineStart =
    Math.max(text.lastIndexOf("\n", keyStart), text.lastIndexOf("\r", keyStart)) + 1;
  const indent = /^[ \t]*/.exec(text.slice(lineStart, keyStart))![0];
  const unit = indent.includes("\t") ? "\t" : "  ";
  return {
    lead: `${eol}${indent}${unit}`,
    sep: `,${eol}${indent}${unit}`,
    trail: `${eol}${indent}`,
  };
}

/**
 * The new text of `.postapad/labels.json` so that its `labels` array holds `labels` in order.
 * `previous === null` (no file yet) creates a canonical file. Otherwise the previous text is
 * edited in place: entries with `from` keep their bytes except the members that changed; new
 * entries are written on one line; entries of `previous` that no label continues are removed.
 * Throws `LabelsFileWriteError("read-only")` when `previous` is invalid or a newer version:
 * such a file is never rewritten.
 */
export function writeLabelsFile(
  previous: string | null,
  labels: readonly LabelsFileLabel[],
): string {
  if (previous === null) {
    return createLabelsFile(labels.map(({ name, color, slot }) => ({ name, color, slot })));
  }
  const r = parseInner(previous);
  if (!r.ok || r.parsed.version > LABELS_FILE_VERSION) {
    throw new LabelsFileWriteError(
      "read-only",
      "The labels file is invalid or newer; it is not rewritten.",
    );
  }
  const p = r.parsed;
  checkLabels(labels, p.entries.length);
  const items = p.array.items;
  if (labels.length === 0) {
    return items.length === 0
      ? previous
      : previous.slice(0, p.array.start) + "[]" + previous.slice(p.array.end);
  }
  const { lead, sep, trail } = arrayLayout(p);
  const parts: string[] = [];
  let prevFrom: number | undefined;
  for (const [i, l] of labels.entries()) {
    if (i > 0) {
      // Two neighbours that were neighbours before keep the separator they had.
      parts.push(
        prevFrom !== undefined && l.from === prevFrom + 1
          ? previous.slice(items[prevFrom]!.end, items[l.from]!.start)
          : sep,
      );
    }
    if (l.from === undefined) parts.push(canonicalEntry(l));
    else parts.push(editEntry(previous, items[l.from] as JsonObjectNode, p.entries[l.from]!, l));
    prevFrom = l.from;
  }
  return (
    previous.slice(0, p.array.start + 1) +
    lead +
    parts.join("") +
    trail +
    previous.slice(p.array.end - 1)
  );
}
