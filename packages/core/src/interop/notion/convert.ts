// Notion "Markdown & CSV" export to Postapad notes (docs/IMPORT-EXPORT.md, Notion import).
// Pure: no DOM, no Node. Pages are adopted verbatim; database rows add keys from their CSV line.
import { attachmentNameFor, uniqueAttachmentName } from "../../attachments/names";
import { deriveTitle } from "../../content/title";
import { adoptNote, updateMetadata, type MetadataPatch } from "../../format/edit";
import { formatDateTime } from "../../format/datetime";
import { parseNote } from "../../format/parse";
import type { Ulid } from "../../format/types";
import { formatEmbed, formatNoteLink } from "../../links/syntax";
import { buildNoteText, countLoss, decodeUtf8, extraKey } from "../common";
import type {
  ConvertContext,
  ConvertedAttachment,
  ConvertedNote,
  ConvertResult,
  ExtraKey,
  LossKind,
  SkippedFile,
  SourceFile,
} from "../types";
import { parseCsv } from "./csv";
import { parseNotionDateValue } from "./dates";

const MAX_BYTES = 256 * 1024 * 1024;
const HEX_SUFFIX = / [0-9a-f]{32}$/;
const stripHex = (s: string): string => s.replace(HEX_SUFFIX, "");
const nfc = (s: string): string => s.normalize("NFC");
const byPath = (a: { path: string }, b: { path: string }): number =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
const dirOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const baseOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const groupOf = (dir: string): string => (dir === "" ? "" : dir.split("/").map(stripHex).join("/"));
const lower = (path: string): string => path.toLowerCase();

interface Page {
  readonly file: SourceFile;
  readonly text: string;
  readonly dir: string;
  id: Ulid;
  /** Row of a database that this page belongs to. */
  row?: RowData;
}

interface RowData {
  readonly name: string;
  readonly topics: string[] | null;
  readonly start: string | null;
  readonly due: string | null;
  readonly extras: ExtraKey[];
  readonly relations: number;
}

interface Database {
  readonly file: SourceFile;
  readonly folder: string;
  readonly rows: RowData[];
}

type Kind = "tags" | "checkbox" | "date" | "relation" | "text";

const RELATION_PATH = /(?:%20| )[0-9a-f]{32}\.md$/;

/** `text (path.md), text (path.md)`: the texts, or `null` when the value is not such a list. */
function parseRelation(cell: string): string[] | null {
  const item = /(.+?) \(([^()\s]*)\)(?:, |$)/y;
  const texts: string[] = [];
  let at = 0;
  while (at < cell.length) {
    item.lastIndex = at;
    const m = item.exec(cell);
    if (m === null || !RELATION_PATH.test(m[2] ?? "")) return null;
    texts.push(m[1] ?? "");
    at = item.lastIndex;
  }
  return texts.length > 0 ? texts : null;
}

function kindOf(header: string, values: readonly string[], off: number): Kind {
  if (header.trim().toLowerCase() === "tags") return "tags";
  if (values.length === 0) return "text";
  if (values.every((v) => v === "Yes" || v === "No")) return "checkbox";
  if (values.every((v) => parseNotionDateValue(v, off) !== null)) return "date";
  if (values.every((v) => parseRelation(v) !== null)) return "relation";
  return "text";
}

const DUE_NAMES = new Set(["due", "deadline", "date"]);

function readDatabase(file: SourceFile, text: string, ctx: ConvertContext): Database {
  const records = parseCsv(text);
  const header = records[0] ?? [];
  const data = records.slice(1);
  const cell = (r: readonly string[], c: number): string => r[c] ?? "";
  const kinds: Kind[] = header.map((h, c) =>
    c === 0
      ? "text"
      : kindOf(
          h,
          data.map((r) => cell(r, c)).filter((v) => v !== ""),
          ctx.offsetMinutes,
        ),
  );
  const dateCols = kinds.flatMap((k, c) => (k === "date" ? [c] : []));
  let dueCol = -1;
  if (ctx.notionDueColumn === undefined) {
    dueCol = dateCols.find((c) => DUE_NAMES.has((header[c] ?? "").trim().toLowerCase())) ?? -1;
  } else if (ctx.notionDueColumn !== null) {
    const want = ctx.notionDueColumn.trim();
    dueCol = dateCols.find((c) => (header[c] ?? "").trim() === want) ?? -1;
  }
  const used = new Set<string>();
  const keys = header.map((h, c) =>
    c === 0 || kinds[c] === "tags" || c === dueCol ? "" : extraKey("notion", h, used),
  );
  const rows = data.map((r): RowData => {
    let topics: string[] | null = null;
    let start: string | null = null;
    let due: string | null = null;
    let relations = 0;
    const extras: ExtraKey[] = [];
    for (let c = 1; c < header.length; c++) {
      const v = cell(r, c);
      if (v === "") continue;
      const key = keys[c] ?? "";
      switch (kinds[c]) {
        case "tags": {
          const list = v
            .split(", ")
            .map((t) => t.trim())
            .filter((t) => t !== "");
          if (list.length > 0) topics = list;
          break;
        }
        case "checkbox":
          extras.push({ key, value: v === "Yes" });
          break;
        case "date": {
          const d = parseNotionDateValue(v, ctx.offsetMinutes) ?? [];
          if (c === dueCol) {
            if (d.length === 2) start = d[0] ?? null;
            due = d[d.length - 1] ?? null;
          } else extras.push({ key, value: d.join("/") });
          break;
        }
        case "relation":
          relations++;
          extras.push({ key, value: (parseRelation(v) ?? []).join(", ") });
          break;
        default:
          extras.push({ key, value: v });
      }
    }
    return { name: cell(r, 0), topics, start, due, extras, relations };
  });
  const base = file.path.endsWith("_all.csv") ? file.path.slice(0, -8) : file.path.slice(0, -4);
  return { file, folder: base, rows };
}

/** Segments of `dir/target` with `.` and `..` resolved; `null` when it leaves the export. */
function resolvePath(dir: string, target: string): string | null {
  const out = dir === "" ? [] : dir.split("/");
  for (const seg of target.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.pop() === undefined) return null;
    } else out.push(seg);
  }
  return out.join("/");
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const LINK = /(`+).*?\1|(!?)\[((?:[^[\]\\]|\\.)*)\]\(([^)\s]*)\)/g;
const ALONE = /^[ \t]*!?\[(?:[^[\]\\]|\\.)*\]\([^)\s]*\)[ \t]*$/;
const SCHEME = /^(?:[a-z][a-z0-9+.-]*:|\/|#|$)/i;

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function convertNotion(files: readonly SourceFile[], ctx: ConvertContext): ConvertResult {
  const lossy: Partial<Record<LossKind, number>> = {};
  const skipped: SkippedFile[] = [];
  const off = ctx.offsetMinutes;
  const stamp = (ms: number | undefined): string => formatDateTime(ms ?? ctx.now, off);

  // 1. Sort the input and read pages and databases.
  const pages: Page[] = [];
  const csvFiles: SourceFile[] = [];
  const attachable = new Map<string, SourceFile>();
  for (const file of [...files].sort(byPath)) {
    const segs = file.path.split("/");
    if (segs.slice(0, -1).some((s) => s.startsWith("."))) {
      skipped.push({ path: file.path, reason: "ignored-folder" });
      continue;
    }
    if (file.bytes.length > MAX_BYTES) {
      skipped.push({ path: file.path, reason: "too-large" });
      continue;
    }
    const ext = lower(file.path);
    if (ext.endsWith(".md")) {
      const text = decodeUtf8(file.bytes);
      if (text === null) {
        skipped.push({ path: file.path, reason: "invalid-utf8" });
        continue;
      }
      const parsed = parseNote(text);
      if (parsed.metadata.state === "invalid" || parsed.readOnly !== null) {
        skipped.push({ path: file.path, reason: "invalid-frontmatter" });
        continue;
      }
      pages.push({ file, text, dir: dirOf(file.path), id: "" as Ulid });
    } else if (ext.endsWith(".csv")) csvFiles.push(file);
    else attachable.set(nfc(file.path), file);
  }

  const csvPaths = new Set(csvFiles.map((f) => f.path));
  const databases: Database[] = [];
  const csvKeys = new Set<string>();
  for (const file of csvFiles) {
    csvKeys.add(nfc(file.path));
    if (!file.path.endsWith("_all.csv") && csvPaths.has(`${file.path.slice(0, -4)}_all.csv`)) {
      skipped.push({ path: file.path, reason: "unsupported-type" });
      continue;
    }
    const text = decodeUtf8(file.bytes);
    if (text === null) {
      skipped.push({ path: file.path, reason: "invalid-utf8" });
      continue;
    }
    databases.push(readDatabase(file, text, ctx));
  }

  // 2. Ids of pages (note order), then match database rows to their pages.
  const pageByPath = new Map<string, Page>();
  for (const page of pages) {
    const own = parseNote(page.text).id;
    page.id = own ?? ctx.newId();
    pageByPath.set(nfc(page.file.path), page);
  }
  const rowless: { db: Database; index: number; id: Ulid }[] = [];
  for (const db of databases) {
    const taken = new Set<Page>();
    const candidates = pages.filter((p) => p.dir === db.folder);
    db.rows.forEach((row, index) => {
      const want = nfc(row.name);
      const page = candidates.find(
        (p) => !taken.has(p) && nfc(stripHex(baseOf(p.file.path).replace(/\.md$/i, ""))) === want,
      );
      if (page === undefined) rowless.push({ db, index, id: "" as Ulid });
      else {
        taken.add(page);
        page.row = row;
      }
    });
  }
  for (const r of rowless) r.id = ctx.newId();

  // 3. Bodies: links and attachments.
  const refs = new Map<string, number>();
  interface NoteState {
    attachments: ConvertedAttachment[];
    names: Map<string, string>;
  }
  const attach = (st: NoteState, file: SourceFile): string => {
    const known = st.names.get(file.path);
    if (known !== undefined) return known;
    const name = uniqueAttachmentName(
      attachmentNameFor(file.path),
      st.attachments.map((a) => a.name),
    );
    st.attachments.push({ name, bytes: file.bytes, sourcePath: file.path });
    st.names.set(file.path, name);
    refs.set(file.path, (refs.get(file.path) ?? 0) + 1);
    return name;
  };

  const convertBody = (body: string, dir: string, st: NoteState): string => {
    type Target =
      | { kind: "page"; page: Page }
      | { kind: "file"; file: SourceFile }
      | { kind: "other" }
      | { kind: "missing"; md: boolean }
      | { kind: "external" };
    const classify = (raw: string): Target => {
      if (SCHEME.test(raw)) return { kind: "external" };
      const hash = raw.indexOf("#");
      const path = resolvePath(dir, decode(hash === -1 ? raw : raw.slice(0, hash)));
      if (path === null) return { kind: "missing", md: /\.md$/i.test(raw) };
      const key = nfc(path);
      const page = pageByPath.get(key);
      if (page !== undefined) return { kind: "page", page };
      if (csvKeys.has(key)) return { kind: "other" };
      const file = attachable.get(key);
      if (file !== undefined) return { kind: "file", file };
      return { kind: "missing", md: /\.md$/i.test(path) };
    };
    let fence = "";
    return body
      .split("\n")
      .map((line) => {
        const cr = line.endsWith("\r") ? "\r" : "";
        const core = cr === "" ? line : line.slice(0, -1);
        const f = FENCE.exec(core);
        if (fence !== "") {
          if (
            f !== null &&
            (f[1] ?? "").startsWith(fence.slice(0, 1)) &&
            (f[1] ?? "").length >= fence.length
          )
            fence = "";
          return line;
        }
        if (f !== null) {
          fence = f[1] ?? "";
          return line;
        }
        const aloneMatch = ALONE.test(core) ? core.trim() : null;
        const out = core.replace(
          LINK,
          (m, tick: string | undefined, bang: string, text: string, target: string) => {
            if (tick !== undefined) return m;
            const t = classify(target);
            if (t.kind === "external" || t.kind === "other") return m;
            if (t.kind === "missing") {
              if (!t.md) countLoss(lossy, "missing-attachment");
              else if (bang !== "!") countLoss(lossy, "notion-link-unresolved");
              return m;
            }
            if (t.kind === "page") {
              if (bang === "!") return m;
              const plain = text.replace(/\\([!-/:-@[-`{-~])/g, "$1");
              return formatNoteLink(t.page.id, { text: plain });
            }
            const name = attach(st, t.file);
            if (aloneMatch === m) return formatEmbed(name);
            countLoss(lossy, "image-link-kept");
            return m;
          },
        );
        // A link alone on its line that became an embed loses its surrounding blanks.
        const embedOnly = aloneMatch !== null && /^!\[\[[^\n]*\]\]$/.test(out.trim());
        return (embedOnly ? out.trim() : out) + cr;
      })
      .join("\n");
  };

  // 4. Build the notes.
  const notes: ConvertedNote[] = [];
  const insertExtras = (text: string, id: Ulid, extra: readonly ExtraKey[]): string => {
    if (extra.length === 0) return text;
    const stampNow = stamp(undefined);
    const lines = buildNoteText({ id, created: stampNow, updated: stampNow }, extra, "").split(
      "\n",
    );
    const from = lines.findIndex((l) => l.startsWith("updated: ")) + 1;
    const to = lines.findIndex((l) => l.startsWith("postapad: "));
    const block = lines
      .slice(from, to)
      .map((l) => `${l}\n`)
      .join("");
    const note = parseNote(text);
    const at = note.entries.find((e) => e.key === "postapad")?.from ?? -1;
    if (at < 0) return text;
    return text.slice(0, at) + block + text.slice(at);
  };

  for (const page of pages) {
    const parsed = parseNote(page.text);
    const st: NoteState = { attachments: [], names: new Map() };
    const body = convertBody(parsed.source.body, page.dir, st);
    const stem = stripHex(baseOf(page.file.path).replace(/\.md$/i, ""));
    const row = page.row;
    if (row !== undefined) countLoss(lossy, "notion-relation-as-text", row.relations);
    const created = stamp(page.file.lastModified);
    const title = nfc(stem) !== nfc(deriveTitle(body)) ? stem : undefined;
    const extra = row?.extras ?? [];
    let text: string;
    if (parsed.metadata.state === "none") {
      text = buildNoteText(
        {
          id: page.id,
          created,
          updated: created,
          ...(title === undefined ? {} : { title }),
          ...(row?.topics ? { topics: row.topics } : {}),
          ...(row?.start ? { start: row.start } : {}),
          ...(row?.due ? { due: row.due } : {}),
          source: baseOf(page.file.path),
        },
        extra,
        body,
      );
    } else {
      const patch: { -readonly [K in keyof MetadataPatch]: MetadataPatch[K] } = {
        source: baseOf(page.file.path),
      };
      if (title !== undefined) patch.title = title;
      if (row?.topics) patch.topics = row.topics;
      if (row?.start) patch.start = row.start;
      if (row?.due) patch.due = row.due;
      const head = page.text.slice(0, page.text.length - parsed.source.body.length);
      const adopted = adoptNote(head + body, { id: page.id, created, updated: created });
      text = insertExtras(updateMetadata(adopted, patch), page.id, extra);
    }
    notes.push({
      id: page.id,
      sourcePath: page.file.path,
      group: groupOf(page.dir),
      text,
      trashed: false,
      attachments: st.attachments,
    });
  }

  for (const r of rowless) {
    const row = r.db.rows[r.index];
    if (row === undefined) continue;
    countLoss(lossy, "notion-relation-as-text", row.relations);
    const created = stamp(r.db.file.lastModified);
    const name = row.name.trim();
    const text = buildNoteText(
      {
        id: r.id,
        created,
        updated: created,
        ...(name === "" ? {} : { title: row.name }),
        ...(row.topics ? { topics: row.topics } : {}),
        ...(row.start ? { start: row.start } : {}),
        ...(row.due ? { due: row.due } : {}),
        source: baseOf(r.db.file.path),
      },
      row.extras,
      "",
    );
    notes.push({
      id: r.id,
      sourcePath: `${r.db.file.path}#row-${String(r.index + 1)}`,
      group: groupOf(r.db.folder),
      text,
      trashed: false,
      attachments: [],
    });
  }

  // 5. Files nobody references go to one extra note.
  const unreferenced = [...attachable.values()].filter((f) => !refs.has(f.path));
  for (const n of refs.values()) countLoss(lossy, "attachment-duplicated", n - 1);
  if (unreferenced.length > 0) {
    const st: NoteState = { attachments: [], names: new Map() };
    const lines = unreferenced.map((f) => formatEmbed(attach(st, f)));
    countLoss(lossy, "unreferenced-attachment", unreferenced.length);
    const id = ctx.newId();
    const now = stamp(undefined);
    notes.push({
      id,
      sourcePath: "",
      group: "",
      text: buildNoteText(
        { id, created: now, updated: now, title: "Other files" },
        [],
        `${lines.join("\n")}\n`,
      ),
      trashed: false,
      attachments: st.attachments,
    });
  }
  return { notes, report: { lossy, skipped: skipped.sort(byPath), fields: [] } };
}
