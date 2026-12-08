// Google Keep import (docs/IMPORT-EXPORT.md, Google Keep). Reads the Takeout `.json` notes only;
// the `.html` twins are skipped. Pure: no DOM, Node or Electron API. Every field is validated, since
// the shape of a Takeout export is not guaranteed.
import { attachmentNameFor, uniqueAttachmentName } from "../../attachments/names";
import { formatDateTime } from "../../format/datetime";
import type { NewNoteMetadata } from "../../format/edit";
import type { DateTimeString, Ulid } from "../../format/types";
import { formatEmbed } from "../../links/syntax";
import { buildNoteText, countLoss, decodeUtf8, extraKey } from "../common";
import type {
  ConvertContext,
  ConvertedAttachment,
  ConvertedNote,
  ConvertReport,
  ExtraKey,
  Importer,
  LossKind,
  ReportedField,
  SkippedFile,
  SourceFile,
} from "../types";

/** Largest input file read (docs/IMPORT-EXPORT.md, 2.6). */
const MAX_FILE_BYTES = 256 * 1024 * 1024;

type Json = unknown;
type JsonObject = Record<string, Json>;

const isObject = (v: Json): v is JsonObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Keep colour -> Postapad colour and whether `keep-color` keeps the original (spec table). */
const COLORS: Readonly<Record<string, { color?: string; keep: boolean }>> = {
  DEFAULT: { keep: false },
  RED: { color: "red", keep: false },
  ORANGE: { color: "orange", keep: false },
  YELLOW: { keep: false },
  GREEN: { color: "green", keep: false },
  TEAL: { color: "teal", keep: false },
  BLUE: { color: "blue", keep: false },
  CERULEAN: { color: "blue", keep: true },
  PURPLE: { color: "purple", keep: false },
  PINK: { color: "pink", keep: false },
  BROWN: { color: "orange", keep: true },
  GRAY: { color: "gray", keep: false },
};

/** Fields with a mapping; a value of the wrong type falls back to the unmapped-field rule. */
const MAPPED = new Set([
  "title",
  "textContent",
  "listContent",
  "labels",
  "color",
  "isPinned",
  "isArchived",
  "isTrashed",
  "createdTimestampUsec",
  "userEditedTimestampUsec",
  "attachments",
  "annotations",
]);
/** Copies of another field: ignored without a count. */
const IGNORED = new Set(["textContentHtml", "textHtml"]);

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const dirOf = (path: string): string => path.slice(0, path.lastIndexOf("/") + 1);
const baseOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const lineBreaks = new RegExp(
  `\r\n|[${String.fromCharCode(0x0a, 0x0d, 0x85, 0x2028, 0x2029)}]`,
  "gu",
);

/** True when `path` is inside a folder named `Keep`. */
function inKeepFolder(path: string): boolean {
  return path.split("/").slice(0, -1).includes("Keep");
}

/** Microseconds since the epoch -> date-time, or `null` when not a usable time. */
function usecToDateTime(v: Json, offsetMinutes: number): DateTimeString | null {
  let n: number;
  if (typeof v === "number") n = v;
  else if (typeof v === "string" && /^\d{1,19}$/u.test(v)) n = Number(v);
  else return null;
  if (!Number.isFinite(n) || n < 0) return null;
  try {
    return formatDateTime(Math.floor(n / 1000), offsetMinutes);
  } catch {
    return null;
  }
}

/** URL text safe inside `(...)` or `<...>` of a Markdown link. */
function safeUrl(url: string): string {
  return url
    .replace(lineBreaks, "")
    .replace(
      /[\s()<>]/gu,
      (c) => `%${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(2, "0")}`,
    );
}

const escapeLinkText = (s: string): string => s.replace(/[\\[\]]/gu, (c) => `\\${c}`);

/** Scalar or list of strings -> a value for a `keep-*` key; `undefined` for anything else. */
function extraValue(v: Json): string | boolean | string[] | undefined {
  if (typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number") return JSON.stringify(v);
  if (Array.isArray(v) && v.every((x): x is string => typeof x === "string")) return v;
  return undefined;
}

interface Folder {
  readonly files: Map<string, SourceFile>;
}

function convert(files: readonly SourceFile[], ctx: ConvertContext) {
  const lossy: Partial<Record<LossKind, number>> = {};
  const skipped: SkippedFile[] = [];
  const fields: ReportedField[] = [];
  const notes: ConvertedNote[] = [];
  const sorted = [...files].sort((a, b) => compareCodeUnits(a.path, b.path));

  const byPath: Folder = { files: new Map(sorted.map((f) => [f.path.normalize("NFC"), f])) };
  const used = new Set<string>(); // files read as notes, html twins or attachments
  const attachedTo = new Map<string, number>(); // attachment path -> notes using it
  const jsonStems = new Set<string>();
  for (const f of sorted)
    if (inKeepFolder(f.path) && /\.json$/iu.test(f.path))
      jsonStems.add(f.path.replace(/\.json$/iu, ""));

  for (const file of sorted) {
    if (!inKeepFolder(file.path) || !/\.json$/iu.test(file.path)) continue;
    if (file.bytes.length > MAX_FILE_BYTES) {
      skipped.push({ path: file.path, reason: "too-large" });
      used.add(file.path);
      continue;
    }
    const text = decodeUtf8(file.bytes);
    if (text === null) {
      skipped.push({ path: file.path, reason: "invalid-utf8" });
      used.add(file.path);
      continue;
    }
    let data: Json;
    try {
      data = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    } catch {
      data = undefined;
    }
    used.add(file.path);
    if (!isObject(data)) {
      skipped.push({ path: file.path, reason: "invalid-json" });
      continue;
    }
    const id: Ulid = ctx.newId();
    notes.push(buildNote(file, data, id));
  }

  function buildNote(file: SourceFile, data: JsonObject, id: Ulid): ConvertedNote {
    const usedKeys = new Set<string>(["keep-color"]);
    const extras: ExtraKey[] = [];
    const reportField = (name: string, value: Json): void => {
      fields.push({
        noteId: id,
        key: extraKey("keep", name, usedKeys),
        value: JSON.stringify(value),
      });
      countLoss(lossy, "metadata-in-report");
    };
    /** The unmapped-field rule for a field without a mapping (or with a value of the wrong type). */
    const unmapped = (name: string, value: Json): void => {
      if (value === null || value === undefined) return;
      const v = extraValue(value);
      if (v === undefined) reportField(name, value);
      else extras.push({ key: extraKey("keep", name, usedKeys), value: v });
    };

    const meta: { -readonly [K in keyof NewNoteMetadata]: NewNoteMetadata[K] } = {
      id,
      created: "",
      updated: "",
    };
    const colorExtra: ExtraKey[] = [];
    const parts: string[] = [];
    const bodyOf = (s: string): string => s.replace(/\r\n|\r/gu, "\n").replace(/\n+$/u, "");

    // Dates.
    const usec = (name: string): DateTimeString | null => {
      const v = data[name];
      if (v === undefined || v === null) return null;
      const t = usecToDateTime(v, ctx.offsetMinutes);
      if (t === null) countLoss(lossy, "invalid-date");
      return t;
    };
    const nowText = formatDateTime(ctx.now, ctx.offsetMinutes);
    const created = usec("createdTimestampUsec") ?? nowText;
    meta.created = created;
    meta.updated = usec("userEditedTimestampUsec") ?? created;

    // Title.
    const title = data.title;
    if (typeof title === "string") {
      if (title.trim() !== "") meta.title = title.replace(lineBreaks, " ");
    } else unmapped("title", title);

    // Colour.
    const color = data.color;
    if (typeof color === "string") {
      const hit = Object.hasOwn(COLORS, color) ? COLORS[color] : undefined;
      if (hit === undefined) colorExtra.push({ key: "keep-color", value: color });
      else {
        if (hit.color !== undefined) meta.color = hit.color;
        if (hit.keep) colorExtra.push({ key: "keep-color", value: color });
      }
    } else unmapped("color", color);

    // Flags.
    for (const [src, dst] of [
      ["isPinned", "pinned"],
      ["isArchived", "archived"],
    ] as const) {
      const v = data[src];
      if (typeof v === "boolean") {
        if (v) meta[dst] = true;
      } else unmapped(src, v);
    }
    let trashed = false;
    if (typeof data.isTrashed === "boolean") trashed = data.isTrashed;
    else unmapped("isTrashed", data.isTrashed);

    // Labels.
    const labels = data.labels;
    if (Array.isArray(labels) && labels.every((l) => isObject(l) && typeof l.name === "string")) {
      const topics: string[] = [];
      for (const l of labels as JsonObject[]) {
        const name = String(l.name).trim();
        if (name !== "" && !topics.includes(name)) topics.push(name);
      }
      if (topics.length > 0) meta.topics = topics;
    } else unmapped("labels", labels);

    // Body: text, list, attachments, web links.
    const tc = data.textContent;
    if (typeof tc === "string") {
      if (tc.trim() !== "") parts.push(bodyOf(tc));
    } else unmapped("textContent", tc);

    const lc = data.listContent;
    if (
      Array.isArray(lc) &&
      lc.every(
        (i) =>
          isObject(i) &&
          typeof i.text === "string" &&
          (i.isChecked === undefined || typeof i.isChecked === "boolean"),
      )
    ) {
      const lines: string[] = [];
      for (const item of lc as JsonObject[]) {
        const t = String(item.text).replace(lineBreaks, " ").trim();
        if (t === "") continue; // an empty checklist row carries nothing
        lines.push(`- [${item.isChecked === true ? "x" : " "}] ${t}`);
      }
      if (lines.length > 0) parts.push(lines.join("\n"));
    } else unmapped("listContent", lc);

    const attachments: ConvertedAttachment[] = [];
    const at = data.attachments;
    if (Array.isArray(at) && at.every((a) => isObject(a) && typeof a.filePath === "string")) {
      const dir = dirOf(file.path);
      const embeds: string[] = [];
      const seen = new Set<string>();
      for (const a of at as JsonObject[]) {
        const base = String(a.filePath).split(/[\\/]/u).pop() ?? "";
        const src = byPath.files.get((dir + base).normalize("NFC"));
        if (base === "" || src === undefined) {
          countLoss(lossy, "missing-attachment");
          continue;
        }
        if (seen.has(src.path)) continue; // the same file listed twice in one note
        seen.add(src.path);
        const n = attachedTo.get(src.path) ?? 0;
        if (n > 0) countLoss(lossy, "attachment-duplicated");
        attachedTo.set(src.path, n + 1);
        used.add(src.path);
        const name = uniqueAttachmentName(
          attachmentNameFor(base),
          attachments.map((x) => x.name),
        );
        attachments.push({ name, bytes: src.bytes, sourcePath: src.path });
        embeds.push(formatEmbed(name));
      }
      if (embeds.length > 0) parts.push(embeds.join("\n"));
    } else unmapped("attachments", at);

    const an = data.annotations;
    if (Array.isArray(an)) {
      const links: string[] = [];
      const other: Json[] = [];
      for (const a of an) {
        if (
          isObject(a) &&
          a.source === "WEBLINK" &&
          typeof a.url === "string" &&
          a.url.trim() !== ""
        ) {
          const url = safeUrl(a.url.trim());
          const t = typeof a.title === "string" ? a.title.replace(lineBreaks, " ").trim() : "";
          links.push(t === "" ? `- <${url}>` : `- [${escapeLinkText(t)}](${url})`);
        } else other.push(a);
      }
      if (links.length > 0) parts.push(links.join("\n"));
      if (other.length > 0) reportField("annotations", other);
    } else unmapped("annotations", an);

    // Everything else, in source order.
    for (const [name, value] of Object.entries(data)) {
      if (MAPPED.has(name) || IGNORED.has(name)) continue;
      unmapped(name, value);
    }
    // Timestamps of the wrong type were counted as invalid dates above; nothing else to keep.

    meta.source = baseOf(file.path);
    const body = parts.length === 0 ? "" : `${parts.join("\n\n")}\n`;
    return {
      id,
      sourcePath: file.path,
      group: "",
      text: buildNoteText(meta, [...colorExtra, ...extras], body),
      trashed,
      attachments,
    };
  }

  // Skipped files in path order: html twins first recognized by stem, the rest unsupported.
  for (const file of sorted) {
    if (used.has(file.path)) continue;
    if (
      inKeepFolder(file.path) &&
      /\.html?$/iu.test(file.path) &&
      jsonStems.has(file.path.replace(/\.html?$/iu, ""))
    )
      skipped.push({ path: file.path, reason: "html-twin" });
    else skipped.push({ path: file.path, reason: "unsupported-type" });
  }
  skipped.sort((a, b) => compareCodeUnits(a.path, b.path));

  const report: ConvertReport = { lossy, skipped, fields };
  return { notes, report };
}

export const keepImporter: Importer = {
  app: "keep",
  implemented: true,
  convert,
};
