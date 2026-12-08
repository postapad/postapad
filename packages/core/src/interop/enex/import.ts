// Evernote ENEX import (docs/IMPORT-EXPORT.md 6). Each `.enex` file is tokenized (never parsed by a DOM
// or an XML library: no DTD, no external entities), its notes become complete Postapad note texts,
// resources become attachments matched to `en-media` by MD5.
import { AttachmentNames, attachmentNameFor } from "../../attachments/names";
import { formatDateTime } from "../../format/datetime";
import type { NewNoteMetadata } from "../../format/edit";
import { normalizeTopics } from "../../format/parse";
import type { DateTimeString, Ulid } from "../../format/types";
import { isUlid } from "../../format/ulid";
import { formatEmbed } from "../../links/syntax";
import { buildNoteText, countLoss, decodeUtf8, encodeUtf8, extraKey } from "../common";
import type {
  ConvertContext,
  ConvertedAttachment,
  ConvertedNote,
  ConvertResult,
  ExtraKey,
  LossKind,
  ReportedField,
  SkippedFile,
  SourceFile,
} from "../types";
import { decodeBase64, md5Hex } from "./bytes";
import { blocksToBody, buildTree, enmlToBlocks, textContent, type EnmlBlock } from "./enml";
import { tokenizePositioned } from "./tokenizer";

/** One input file larger than this is skipped as `too-large`. */
export const MAX_ENEX_BYTES = 256 * 1024 * 1024;

/** `note-attributes` kept as `enex-<name>` strings, in this order (docs/IMPORT-EXPORT.md 6.1). */
const LISTED_ATTRIBUTES = [
  "subject-date",
  "latitude",
  "longitude",
  "altitude",
  "author",
  "source",
  "source-url",
  "source-application",
  "reminder-order",
  "reminder-done-time",
  "place-name",
  "content-class",
] as const;

const DATE_ATTRIBUTES: ReadonlySet<string> = new Set(["subject-date", "reminder-done-time"]);

/** File extension for a resource without a file name, by MIME type. */
export const MIME_EXTENSIONS: ReadonlyMap<string, string> = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
  ["image/svg+xml", "svg"],
  ["application/pdf", "pdf"],
  ["audio/mpeg", "mp3"],
  ["audio/wav", "wav"],
  ["audio/x-m4a", "m4a"],
  ["video/mp4", "mp4"],
  ["text/plain", "txt"],
  ["text/html", "html"],
]);

type Tree = ReturnType<typeof buildTree>;
type TreeNode = Tree["children"][number];
const isEl = (n: TreeNode): n is Tree => "name" in n;

const children = (el: Tree): Tree[] => el.children.filter(isEl);
const child = (el: Tree, name: string): Tree | undefined =>
  el.children.find((c): c is Tree => isEl(c) && c.name === name);
const attrOf = (el: Tree, name: string): string | undefined =>
  el.attrs.find(([k]) => k === name)?.[1];

/** Every element closed by its own end tag (a truncated file is not read). */
function allClosed(el: Tree): boolean {
  const stack: Tree[] = [el];
  while (stack.length > 0) {
    const e = stack.pop()!;
    if (!e.closed) return false;
    for (const c of e.children) if (isEl(c)) stack.push(c);
  }
  return true;
}

/** `YYYYMMDDTHHMMSSZ` (UTC) as epoch ms, or null. */
export function parseEnexTime(s: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(s.trim());
  if (!m) return null;
  const [y, mo, d, h, mi, se] = m.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const ms = Date.UTC(y, mo - 1, d, h, mi, se);
  const t = new Date(ms);
  if (
    t.getUTCFullYear() !== y ||
    t.getUTCMonth() !== mo - 1 ||
    t.getUTCDate() !== d ||
    t.getUTCHours() !== h ||
    t.getUTCMinutes() !== mi ||
    t.getUTCSeconds() !== se
  ) {
    return null;
  }
  return ms;
}

/** An ENEX time as a Postapad date-time, or null when it is not a valid time. */
function enexDateTime(s: string, offsetMinutes: number): DateTimeString | null {
  const ms = parseEnexTime(s);
  if (ms === null) return null;
  try {
    return formatDateTime(ms, offsetMinutes);
  } catch {
    return null;
  }
}

const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

interface FileState {
  readonly path: string;
  readonly ctx: ConvertContext;
  readonly lossy: Partial<Record<LossKind, number>>;
  readonly fields: ReportedField[];
  /** Resources of the file so far (`#resource-<n>` is 1-based per file). */
  resources: number;
}

/** Converts one `<note>` element. */
function convertNote(note: Tree, index: number, st: FileState): ConvertedNote {
  const { ctx, lossy } = st;
  const notePath = `${st.path}#note-${String(index)}`;

  let ownId: Ulid | null = null;
  for (const attrs of children(note).filter((c) => c.name === "note-attributes")) {
    for (const a of children(attrs)) {
      if (a.name !== "application-data" || attrOf(a, "key") !== "postapad-id") continue;
      const v = textContent(a.children).trim().toUpperCase();
      if (ownId === null && isUlid(v)) ownId = v;
    }
  }
  const id = ownId ?? ctx.newId();

  const now = formatDateTime(ctx.now, ctx.offsetMinutes);
  const time = (el: Tree | undefined): DateTimeString | null => {
    if (el === undefined) return null;
    const v = enexDateTime(textContent(el.children), ctx.offsetMinutes);
    if (v === null) countLoss(lossy, "invalid-date");
    return v;
  };
  const created = time(child(note, "created")) ?? now;
  const updated = time(child(note, "updated")) ?? created;

  const title = textContent(child(note, "title")?.children ?? [])
    .replace(/\s+/g, " ")
    .trim();
  const topics = normalizeTopics(
    children(note)
      .filter((c) => c.name === "tag")
      .map((c) => textContent(c.children)),
  );

  // Note attributes: reminder, listed keys in order, then any other scalar in document order.
  const used = new Set<string>();
  const extra: ExtraKey[] = [];
  const reported: { name: string; value: string }[] = [];
  let due: DateTimeString | undefined;
  const attrValues = new Map<string, string[]>();
  const otherAttrs: [string, string][] = [];
  for (const attrs of children(note).filter((c) => c.name === "note-attributes")) {
    for (const a of children(attrs)) {
      if (a.name === "application-data") {
        if (attrOf(a, "key") !== "postapad-id") countLoss(lossy, "application-data");
        continue;
      }
      const value = textContent(a.children).trim();
      if (value === "") continue;
      if (a.name === "reminder-time") {
        const v = enexDateTime(value, ctx.offsetMinutes);
        if (v !== null && due === undefined) due = v;
        else if (v === null) {
          countLoss(lossy, "invalid-date");
          otherAttrs.push([a.name, value]);
        }
        continue;
      }
      if ((LISTED_ATTRIBUTES as readonly string[]).includes(a.name)) {
        const list = attrValues.get(a.name) ?? [];
        list.push(value);
        attrValues.set(a.name, list);
      } else otherAttrs.push([a.name, value]);
    }
  }
  for (const name of LISTED_ATTRIBUTES) {
    for (const value of attrValues.get(name) ?? []) {
      let v = value;
      if (DATE_ATTRIBUTES.has(name)) {
        const converted = enexDateTime(value, ctx.offsetMinutes);
        if (converted === null) countLoss(lossy, "invalid-date");
        else v = converted;
      }
      extra.push({ key: extraKey("enex", name, used), value: v });
    }
  }
  for (const [name, value] of otherAttrs) extra.push({ key: extraKey("enex", name, used), value });

  // Resources: decoded, named, matched by MD5.
  const attachments: ConvertedAttachment[] = [];
  const names = new AttachmentNames();
  const byHash = new Map<string, string>();
  const referenced = new Set<string>();
  let own = 0;
  for (const res of children(note).filter((c) => c.name === "resource")) {
    st.resources++;
    own++;
    const data = child(res, "data");
    const encoding = data ? (attrOf(data, "encoding") ?? "base64").trim().toLowerCase() : "";
    const bytes = data && encoding === "base64" ? decodeBase64(textContent(data.children)) : null;
    if (bytes === null) {
      countLoss(lossy, "missing-attachment");
      continue;
    }
    const mime = textContent(child(res, "mime")?.children ?? [])
      .trim()
      .toLowerCase();
    const resAttrs = child(res, "resource-attributes");
    const fileName = resAttrs
      ? textContent(child(resAttrs, "file-name")?.children ?? []).trim()
      : "";
    const wanted =
      fileName !== ""
        ? attachmentNameFor(fileName)
        : `attachment-${String(own)}.${MIME_EXTENSIONS.get(mime) ?? "bin"}`;
    const name = names.unique(wanted);
    const hash = md5Hex(bytes);
    if (!byHash.has(hash)) byHash.set(hash, name);
    attachments.push({ name, bytes, sourcePath: `${st.path}#resource-${String(st.resources)}` });
  }

  // Other elements of the note (Evernote tasks and newer elements): report only.
  const KNOWN = new Set([
    "title",
    "content",
    "created",
    "updated",
    "tag",
    "note-attributes",
    "resource",
  ]);
  for (const c of children(note)) {
    if (KNOWN.has(c.name)) continue;
    const parts = children(c);
    let value: string;
    if (parts.length === 0) value = JSON.stringify(textContent(c.children).trim());
    else {
      const obj: Record<string, string> = {};
      for (const p of parts) if (!(p.name in obj)) obj[p.name] = textContent(p.children).trim();
      value = JSON.stringify(obj);
    }
    reported.push({ name: c.name, value });
  }

  // Content: ENML from text and CDATA, then Markdown.
  const content = child(note, "content");
  const enml = content ? content.children.map((c) => (isEl(c) ? "" : c.text)).join("") : "";
  let crypt = 0;
  const converted = enmlToBlocks(enml, {
    lossy,
    mediaName: (hash) => {
      const name = byHash.get(hash) ?? null;
      if (name !== null) referenced.add(name);
      return name;
    },
    addEncrypted: (raw) => {
      crypt++;
      const name = names.unique(`encrypted-${String(crypt)}.enc`);
      const bytes = encodeUtf8(raw);
      attachments.push({ name, bytes, sourcePath: notePath });
      return name;
    },
  });
  const blocks: EnmlBlock[] = [...converted.blocks];
  for (const a of attachments) {
    if (a.sourcePath === notePath || referenced.has(a.name)) continue;
    blocks.push({ lines: [formatEmbed(a.name)], spaced: true });
    countLoss(lossy, "unreferenced-attachment");
  }

  const meta: NewNoteMetadata = {
    id,
    created,
    updated,
    ...(title !== "" ? { title } : {}),
    ...(topics.length > 0 ? { topics } : {}),
    ...(due !== undefined ? { due } : {}),
    source: baseName(st.path),
  };
  for (const r of reported) {
    st.fields.push({ noteId: id, key: extraKey("enex", r.name, used), value: r.value });
    countLoss(lossy, "metadata-in-report");
  }
  return {
    id,
    sourcePath: notePath,
    group: "",
    text: buildNoteText(meta, extra, blocksToBody(blocks)),
    trashed: false,
    attachments,
  };
}

/** Converts the `.enex` files of an import (docs/IMPORT-EXPORT.md 6). */
export function convertEnex(files: readonly SourceFile[], ctx: ConvertContext): ConvertResult {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const notes: ConvertedNote[] = [];
  const skipped: SkippedFile[] = [];
  const lossy: Partial<Record<LossKind, number>> = {};
  const fields: ReportedField[] = [];
  for (const file of sorted) {
    if (!/\.enex$/i.test(file.path)) {
      skipped.push({ path: file.path, reason: "unsupported-type" });
      continue;
    }
    if (file.bytes.length > MAX_ENEX_BYTES) {
      skipped.push({ path: file.path, reason: "too-large" });
      continue;
    }
    let text = decodeUtf8(file.bytes);
    if (text === null) {
      skipped.push({ path: file.path, reason: "invalid-utf8" });
      continue;
    }
    if (text.startsWith("﻿")) text = text.slice(1);
    const tree = buildTree(tokenizePositioned(text), text.length);
    const exportEl = children(tree).find((c) => c.name === "en-export");
    if (exportEl === undefined || !allClosed(exportEl)) {
      skipped.push({ path: file.path, reason: "invalid-xml" });
      continue;
    }
    // Counts and fields of a file are kept only when the whole file converts.
    const st: FileState = { path: file.path, ctx, lossy: {}, fields: [], resources: 0 };
    const fileNotes = children(exportEl)
      .filter((c) => c.name === "note")
      .map((n, k) => convertNote(n, k + 1, st));
    notes.push(...fileNotes);
    for (const [k, v] of Object.entries(st.lossy) as [LossKind, number][]) countLoss(lossy, k, v);
    fields.push(...st.fields);
  }
  return { notes, report: { lossy, skipped, fields } };
}
