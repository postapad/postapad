// Shared engine of the folder-of-Markdown importers: Obsidian (docs/IMPORT-EXPORT.md section 3) and
// generic Markdown (section 9). Pure: file bytes in, complete note texts out.
import { scanBody } from "../../content/scan";
import { deriveTitle } from "../../content/title";
import { FORMAT_VERSION } from "../../format/constants";
import { formatDateTime } from "../../format/datetime";
import { MetadataEditError, updateMetadata } from "../../format/edit";
import { collisionKey } from "../../format/filename";
import { parseNote, normalizeTopics, serializeNote, type ParsedNote } from "../../format/parse";
import { isCodeNote } from "../../format/accessors";
import { resolveScalar, type YamlNode } from "../../format/yaml";
import type { KnownMetadata, NoteKey, Ulid } from "../../format/types";
import { AttachmentNames, attachmentNameFor } from "../../attachments/names";
import { findLinks } from "../../links/find";
import { formatEmbed, formatNoteLink } from "../../links/syntax";
import { buildNoteText, countLoss, decodeUtf8 } from "../common";
import type {
  ConvertContext,
  ConvertedAttachment,
  ConvertedNote,
  ConvertReport,
  ConvertResult,
  InteropApp,
  LossKind,
  SkippedFile,
  SkipReason,
  SourceFile,
} from "../types";

/** One input file larger than this is skipped (docs/IMPORT-EXPORT.md 2.6). */
export const MAX_FILE_BYTES = 256 * 1024 * 1024;

export interface FolderMode {
  readonly app: InteropApp;
  /** Files read as notes (the others are attachments). */
  isNote(path: string): boolean;
  /** Obsidian: `#tag` in the text becomes a topic; wiki embeds are resolved. */
  readonly obsidian: boolean;
  /** A note that already has a valid id is kept byte for byte (Markdown folders). */
  readonly keepIdNotesVerbatim: boolean;
}

/** Notes built before the engine runs (restored Obsidian exports) and the files they used up. */
export interface Prebuilt {
  readonly notes: readonly ConvertedNote[];
  readonly consumed: ReadonlySet<string>;
  readonly skipped: readonly SkippedFile[];
}

export const cmpPath = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
export const dirOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));
export const baseOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

function hasIgnoredDir(path: string): boolean {
  const parts = path.split("/");
  return parts.slice(0, -1).some((p) => p.startsWith("."));
}

function stemOf(path: string): string {
  const b = baseOf(path);
  const dot = b.lastIndexOf(".");
  return dot > 0 ? b.slice(0, dot) : b;
}

const MD_EXT = /\.(md|markdown)$/iu;
const EXTENSION = /\.[A-Za-z0-9]{1,10}$/u;
const SCHEME = /^[a-z][a-z0-9+.-]*:/iu;

/** Path `dest` relative to folder `dir`, normalized; `null` when it leaves the root or is not relative. */
export function resolveRelative(dir: string, dest: string): string | null {
  if (dest === "" || dest.startsWith("/") || dest.startsWith("#") || SCHEME.test(dest)) return null;
  const out = dir === "" ? [] : dir.split("/");
  for (const seg of dest.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(seg);
  }
  return out.length === 0 ? null : out.join("/");
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

interface Cand {
  readonly file: SourceFile;
  readonly text: string;
  readonly parsed: ParsedNote;
  id: Ulid;
}

interface Entry {
  readonly path: string;
  readonly key: string;
}

interface Index {
  readonly entries: readonly Entry[];
  readonly byKey: ReadonlyMap<string, readonly Entry[]>;
  /** The first entry per exact name (as `nameOf` gives it), and per folded name. */
  readonly byName: ReadonlyMap<string, Entry>;
  readonly byNameKey: ReadonlyMap<string, Entry>;
  /** Entries per exact base name. */
  readonly byBase: ReadonlyMap<string, readonly Entry[]>;
}

/** Finds a file for an Obsidian-style target (docs/IMPORT-EXPORT.md 3, Finding files). */
function findIn(index: Index, target: string, fromDir: string): string | null {
  const t = target.replace(/^\/+/u, "");
  if (t === "") return null;
  if (t.includes("/")) {
    const candidates = [t, fromDir === "" ? t : `${fromDir}/${t}`];
    for (const c of candidates) {
      const hit = index.byName.get(c);
      if (hit) return hit.path;
    }
    for (const c of candidates) {
      const hit = index.byNameKey.get(collisionKey(c));
      if (hit) return hit.path;
    }
    return null;
  }
  const exact = index.byBase.get(t) ?? [];
  const list = exact.length > 0 ? exact : (index.byKey.get(collisionKey(t)) ?? []);
  if (list.length === 0) return null;
  const same = list.find((e) => dirOf(e.path) === fromDir);
  if (same) return same.path;
  let best = list[0]!;
  for (const e of list) if (e.path.length < best.path.length) best = e;
  return best.path;
}

function buildIndex(paths: readonly string[], nameOf: (p: string) => string): Index {
  const entries = paths.map((path) => ({ path, key: collisionKey(baseOf(nameOf(path))) }));
  const byKey = new Map<string, Entry[]>();
  const byBase = new Map<string, Entry[]>();
  const byName = new Map<string, Entry>();
  const byNameKey = new Map<string, Entry>();
  const push = (m: Map<string, Entry[]>, k: string, e: Entry) => {
    const l = m.get(k);
    if (l) l.push(e);
    else m.set(k, [e]);
  };
  for (const e of entries) {
    push(byKey, e.key, e);
    const name = nameOf(e.path);
    push(byBase, baseOf(name), e);
    if (!byName.has(name)) byName.set(name, e);
    const nk = collisionKey(name);
    if (!byNameKey.has(nk)) byNameKey.set(nk, e);
  }
  return { entries, byKey, byName, byNameKey, byBase };
}

function scalarText(node: YamlNode): string | null {
  if (node.kind !== "scalar") return null;
  const v = resolveScalar(node);
  if (v === null) return null;
  if (v.type === "str") return v.value;
  if (v.type === "int" || v.type === "float") return node.text;
  return null;
}

/** Tags of the `tags` frontmatter key (list of strings, or one string split at commas and whitespace). */
export function frontmatterTags(parsed: ParsedNote): string[] {
  const entry = parsed.entries.find((e) => e.key === "tags");
  if (!entry) return [];
  const raw: string[] = [];
  if (entry.value.kind === "seq") {
    for (const item of entry.value.items) {
      const s = scalarText(item);
      if (s !== null) raw.push(s.trim());
    }
  } else {
    const s = scalarText(entry.value);
    if (s !== null) raw.push(...s.split(/[,\s]+/u));
  }
  return raw.map((t) => t.replace(/^#+/u, "")).filter((t) => t !== "");
}

const TAG = /(?<![^\s])#([\p{L}\p{N}_/-]+)/gu;

/** Inline `#tag`s of a body in text order (docs/IMPORT-EXPORT.md 3). */
export function inlineTags(body: string): string[] {
  const chars = body.split("");
  const blank = (from: number, to: number): void => {
    for (let i = from; i < to; i++) if (chars[i] !== "\n" && chars[i] !== "\r") chars[i] = "\u0000";
  };
  for (const l of scanBody(body)) {
    if (l.kind === "fence" || l.kind === "indented-code") blank(l.start, l.start + l.text.length);
    else {
      for (const m of l.text.matchAll(/(`+)(?:(?!\1).)+?\1(?!`)/gu)) {
        blank(l.start + m.index, l.start + m.index + m[0].length);
      }
    }
  }
  const links = findLinks(body);
  for (const r of [...links.notes, ...links.urls, ...links.embeds, ...links.noteEmbeds]) {
    blank(r.from, r.to);
  }
  const masked = chars.join("");
  const out: string[] = [];
  for (const m of masked.matchAll(TAG)) {
    const tag = m[1]!;
    if (/[^\p{N}]/u.test(tag)) out.push(tag);
  }
  return out;
}

interface Edit {
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

function applyEdits(body: string, edits: Edit[]): string {
  edits.sort((a, b) => a.from - b.from);
  let out = "";
  let at = 0;
  for (const e of edits) {
    if (e.from < at) continue;
    out += body.slice(at, e.from) + e.text;
    at = e.to;
  }
  return out + body.slice(at);
}

function aloneOnLine(body: string, from: number, to: number): boolean {
  let s = from;
  while (s > 0 && body[s - 1] !== "\n" && body[s - 1] !== "\r") s--;
  let e = to;
  while (e < body.length && body[e] !== "\n" && body[e] !== "\r") e++;
  return /^[ \t]*$/u.test(body.slice(s, from)) && /^[ \t]*$/u.test(body.slice(to, e));
}

export function convertFolder(
  files: readonly SourceFile[],
  ctx: ConvertContext,
  mode: FolderMode,
  pre?: Prebuilt,
): ConvertResult {
  const lossy: Partial<Record<LossKind, number>> = {};
  const skipped: SkippedFile[] = [...(pre?.skipped ?? [])];
  const consumed = pre?.consumed ?? new Set<string>();
  const skip = (path: string, reason: SkipReason): void => {
    skipped.push({ path, reason });
  };
  const when = (ms: number): string => formatDateTime(ms, ctx.offsetMinutes);
  const sorted = [...files].sort((a, b) => cmpPath(a.path, b.path));

  // Pass 1: classify and decode.
  const cands: Cand[] = [];
  const others: SourceFile[] = [];
  const notePaths = new Set<string>();
  for (const f of sorted) {
    if (consumed.has(f.path)) continue;
    if (hasIgnoredDir(f.path)) {
      skip(f.path, "ignored-folder");
      continue;
    }
    if (f.bytes.length > MAX_FILE_BYTES) {
      skip(f.path, "too-large");
      continue;
    }
    if (!mode.isNote(f.path)) {
      others.push(f);
      continue;
    }
    notePaths.add(f.path);
    const text = decodeUtf8(f.bytes);
    if (text === null) {
      skip(f.path, "invalid-utf8");
      continue;
    }
    const parsed = parseNote(text);
    const badId =
      parsed.id === null &&
      (parsed.readOnly !== null || parsed.entries.some((e) => e.key === "id"));
    if (parsed.metadata.state === "invalid" || badId) {
      skip(f.path, "invalid-frontmatter");
      continue;
    }
    cands.push({ file: f, text, parsed, id: "" as Ulid });
  }

  // Pass 2: ids in note order (a note with an id of its own keeps it).
  for (const c of cands)
    c.id = c.parsed.id !== null ? (c.parsed.id.toUpperCase() as Ulid) : ctx.newId();

  const fileIndex = buildIndex(
    others.map((o) => o.path),
    (p) => p,
  );
  const noteIndex = buildIndex(
    cands.map((c) => c.file.path),
    (p) => p.replace(MD_EXT, ""),
  );
  const noteById = new Map(cands.map((c) => [c.file.path, c.id]));
  const byPath = new Map(others.map((o) => [o.path, o]));
  const byFold = new Map(others.map((o) => [collisionKey(o.path), o]));
  const usage = new Map<string, number>();

  const notes: ConvertedNote[] = [...(pre?.notes ?? [])];
  for (const c of cands) {
    const path = c.file.path;
    const dir = dirOf(path);
    const attachments: ConvertedAttachment[] = [];
    const names = new Map<string, string>();
    const taken = new AttachmentNames();
    const attach = (f: SourceFile): string => {
      let name = names.get(f.path);
      if (name === undefined) {
        name = taken.unique(attachmentNameFor(f.path));
        names.set(f.path, name);
        attachments.push({ name, bytes: f.bytes, sourcePath: f.path });
        usage.set(f.path, (usage.get(f.path) ?? 0) + 1);
      }
      return name;
    };

    const verbatim = mode.keepIdNotesVerbatim && c.parsed.id !== null;
    let body = c.parsed.source.body;
    const links = verbatim ? null : findLinks(body);
    const edits: Edit[] = [];
    if (links) {
      if (mode.obsidian) {
        for (const e of links.embeds) {
          const inner = body.slice(e.from + 3, e.to - 2);
          const bar = inner.indexOf("|");
          const target = (bar < 0 ? inner : inner.slice(0, bar)).trim();
          const textRaw = bar < 0 ? null : inner.slice(bar + 1).trim();
          const hash = target.indexOf("#");
          const pathPart = (hash < 0 ? target : target.slice(0, hash)).trim();
          if (pathPart === "") continue;
          let hit: string | null = null;
          if (EXTENSION.test(baseOf(pathPart)) && !MD_EXT.test(pathPart)) {
            hit = findIn(fileIndex, pathPart, dir);
            if (hit === null && hash >= 0) hit = findIn(fileIndex, target, dir);
          }
          if (hit !== null) {
            const name = attach(byPath.get(hit)!);
            if (bar >= 0 || hash >= 0 || pathPart.includes("/"))
              countLoss(lossy, "embed-rewritten");
            edits.push({ from: e.from, to: e.to, text: formatEmbed(name) });
            continue;
          }
          const noteTarget = pathPart.replace(MD_EXT, "");
          const note = findIn(noteIndex, noteTarget, dir);
          if (note !== null) {
            const id = noteById.get(note)!;
            const anchor = hash < 0 ? null : target.slice(hash + 1).trim();
            const text = textRaw !== null && textRaw !== "" ? textRaw : pathPart;
            edits.push({
              from: e.from,
              to: e.to,
              text: `!${formatNoteLink(id, { anchor, text })}`,
            });
            continue;
          }
          countLoss(lossy, "missing-attachment");
        }
      }
      for (const u of links.urls) {
        if (u.kind !== "inline") continue;
        const dest = safeDecode(u.href);
        const candidates = [dest];
        const h = dest.indexOf("#");
        if (h > 0) candidates.push(dest.slice(0, h));
        let file: SourceFile | undefined;
        let resolvedNote = false;
        for (const d of candidates) {
          const r = resolveRelative(dir, d);
          if (r === null) continue;
          file = byPath.get(r) ?? byFold.get(collisionKey(r));
          if (file) break;
          if (notePaths.has(r)) resolvedNote = true;
        }
        if (file === undefined) {
          const r = resolveRelative(dir, candidates[candidates.length - 1]!);
          if (u.image && r !== null && !resolvedNote && !notePaths.has(r)) {
            countLoss(lossy, "missing-attachment");
          }
          continue;
        }
        const name = attach(file);
        if (aloneOnLine(body, u.from, u.to)) {
          edits.push({ from: u.from, to: u.to, text: formatEmbed(name) });
        } else countLoss(lossy, "image-link-kept");
      }
    }
    const tags = mode.obsidian && links ? inlineTags(body) : [];
    if (edits.length > 0) body = applyEdits(body, edits);

    const known: KnownMetadata = c.parsed.metadata.known;
    for (const k of c.parsed.metadata.invalidKeys) {
      if (k === "created" || k === "updated" || k === "start" || k === "due")
        countLoss(lossy, "invalid-date");
    }
    let text = c.text;
    if (!verbatim) {
      const has = (k: string): boolean => c.parsed.entries.some((e) => e.key === k);
      const time = when(c.file.lastModified ?? ctx.now);
      const patch: { -readonly [K in NoteKey]?: KnownMetadata[K] } = {};
      if (c.parsed.id === null) patch.id = c.id;
      if (!has("created")) patch.created = time;
      if (!has("updated")) patch.updated = time;
      if (!has("postapad")) patch.postapad = FORMAT_VERSION;
      if (mode.obsidian && !has("title")) {
        const stem = stemOf(path);
        const derived = deriveTitle(body, { code: isCodeNote(known) });
        if (derived.normalize("NFC") !== stem.normalize("NFC")) patch.title = stem;
      }
      if (!has("source")) patch.source = baseOf(path);
      if (!c.parsed.metadata.invalidKeys.includes("topics")) {
        const existing = known.topics ?? [];
        const merged = normalizeTopics([...existing, ...frontmatterTags(c.parsed), ...tags]);
        if (merged.length > 0 && JSON.stringify(merged) !== JSON.stringify(existing)) {
          patch.topics = merged;
        }
      }
      try {
        text = updateMetadata(serializeNote({ ...c.parsed.source, body }), patch);
      } catch (e) {
        if (!(e instanceof MetadataEditError)) throw e;
        skip(path, "invalid-frontmatter");
        continue;
      }
    }
    notes.push({
      id: c.id,
      sourcePath: path,
      group: dir,
      text,
      trashed: false,
      attachments,
    });
  }

  // Extra copies of a file attached to several notes.
  for (const n of usage.values()) countLoss(lossy, "attachment-duplicated", n - 1);

  // Files nobody references: one extra note, built last.
  const loose = others.filter((o) => !usage.has(o.path));
  if (loose.length > 0) {
    const used = new AttachmentNames();
    const atts: ConvertedAttachment[] = [];
    let body = "";
    for (const f of loose) {
      const name = used.unique(attachmentNameFor(f.path));
      atts.push({ name, bytes: f.bytes, sourcePath: f.path });
      body += `${formatEmbed(name)}\n`;
    }
    countLoss(lossy, "unreferenced-attachment", loose.length);
    const t = when(ctx.now);
    const id = ctx.newId();
    notes.push({
      id,
      sourcePath: "",
      group: "",
      text: buildNoteText({ id, created: t, updated: t, title: "Other files" }, [], body),
      trashed: false,
      attachments: atts,
    });
  }

  skipped.sort((a, b) => cmpPath(a.path, b.path));
  const report: ConvertReport = { lossy, skipped, fields: [] };
  return { notes, report };
}
