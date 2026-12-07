// Pure model of the properties panel: which frontmatter keys are shown, which are editable, and how an edited
// text becomes a metadata patch. DOM-free (unit-tested).
import {
  noteColor,
  noteShape,
  parseNote,
  type FrontmatterEntry,
  type MetadataPatch,
  type NoteKey,
} from "@postapad/core";

/** Keys the panel edits, in display order. */
export const EDITABLE_KEYS = [
  "title",
  "topics",
  "start",
  "due",
  "color",
  "shape",
  "pinned",
  "archived",
  "code",
  "source",
] as const satisfies readonly NoteKey[];
export type EditableKey = (typeof EDITABLE_KEYS)[number];

/** Known keys that Postapad maintains itself: shown, never edited here. */
export const INFO_KEYS = [
  "id",
  "created",
  "updated",
  "postapad",
  "ai-chat",
] as const satisfies readonly NoteKey[];

export interface RawRow {
  key: string;
  /** The value text as written (may span several lines). */
  value: string;
}

export interface PropertiesModel {
  /** "none": no frontmatter yet (editable fields are shown empty); "invalid": the block is not valid YAML. */
  state: "none" | "valid" | "invalid";
  values: Record<EditableKey, string | boolean>;
  /** Info keys that are present, with their text. */
  info: RawRow[];
  /** Unknown keys and known keys with an invalid value, read-only, in file order. */
  other: RawRow[];
  /** The whole block, for an invalid one. */
  rawBlock: string;
}

const isEditable = (k: string): k is EditableKey =>
  (EDITABLE_KEYS as readonly string[]).includes(k);
const isInfo = (k: string): boolean => (INFO_KEYS as readonly string[]).includes(k);

/** The value of an entry as written: the text after `key:` up to the end of its extent. */
export function entryValueText(prefix: string, e: FrontmatterEntry): string {
  const raw = prefix.slice(e.from, e.to).replace(/(\r\n|\r|\n)$/, "");
  const colon = raw.indexOf(":");
  return (colon < 0 ? "" : raw.slice(colon + 1)).replace(/^[ \t]+/, "");
}

/** `prefix` = BOM + frontmatter of a note (or the whole text; the body is ignored). */
export function buildModel(prefix: string): PropertiesModel {
  const note = parseNote(prefix);
  const known = note.metadata.known;
  const code = known.code;
  const values: Record<EditableKey, string | boolean> = {
    title: known.title ?? "",
    topics: (known.topics ?? []).join(", "),
    start: known.start ?? "",
    due: known.due ?? "",
    color: noteColor(known),
    shape: noteShape(known),
    pinned: known.pinned === true,
    archived: known.archived === true,
    code: code === undefined || code === false ? "" : code === true ? "true" : code,
    source: known.source ?? "",
  };
  const model: PropertiesModel = {
    state: note.metadata.state,
    values,
    info: [],
    other: [],
    rawBlock: "",
  };
  if (note.metadata.state === "invalid") {
    const fm = note.source.frontmatter;
    model.rawBlock = fm ? fm.yaml : "";
    return model;
  }
  const invalid = new Set<string>(note.metadata.invalidKeys);
  for (const e of note.entries) {
    const row = { key: e.key, value: entryValueText(prefix, e) };
    if (invalid.has(e.key) || (!isEditable(e.key) && !isInfo(e.key))) model.other.push(row);
    else if (isInfo(e.key)) model.info.push(row);
  }
  return model;
}

/** Keys whose value cannot be edited because the file has an invalid value for them. */
export function lockedKeys(prefix: string): ReadonlySet<string> {
  return new Set(parseNote(prefix).metadata.invalidKeys);
}

/** The patch for an edited field; `null` removes the key. */
export function patchFor(key: EditableKey, value: string | boolean): MetadataPatch {
  switch (key) {
    case "pinned":
    case "archived":
      return { [key]: value === true ? true : null };
    case "topics": {
      const list = String(value)
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s !== "");
      return { topics: list.length > 0 ? list : null };
    }
    case "code": {
      const v = String(value).trim();
      return { code: v === "" || v === "false" ? null : v === "true" ? true : v };
    }
    default: {
      const v = String(value);
      return { [key]: v.trim() === "" ? null : v };
    }
  }
}
