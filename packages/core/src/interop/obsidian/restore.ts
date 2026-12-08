// Re-import of an Obsidian export made by Postapad (docs/IMPORT-EXPORT.md, section 7, Re-import): notes the
// restore map vouches for get their exact text back instead of being converted.
import { normalizeTopics, parseNote, serializeNote } from "../../format/parse";
import { sameUlid } from "../../format/ulid";
import type { Ulid } from "../../format/types";
import { decodeUtf8 } from "../common";
import { baseOf, cmpPath, dirOf, type Prebuilt } from "../markdown/folder";
import type { ConvertedAttachment, ConvertedNote, SkippedFile, SourceFile } from "../types";

export const RESTORE_MAP_NAME = ".postapad/obsidian-export.json";

interface MapEntry {
  readonly id: string;
  readonly tags: boolean;
  readonly links: readonly (readonly [string, string])[];
}

function readEntry(v: unknown): MapEntry | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.id !== "string" || !Array.isArray(o.links)) return null;
  const links: [string, string][] = [];
  for (const p of o.links as unknown[]) {
    if (
      !Array.isArray(p) ||
      p.length !== 2 ||
      typeof p[0] !== "string" ||
      typeof p[1] !== "string"
    ) {
      return null;
    }
    links.push([p[0], p[1]]);
  }
  return { id: o.id, tags: o.tags === true, links };
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** The exact text of a restored note: the original link texts back, the added `tags` line removed. */
function restoreText(text: string, entry: MapEntry): string | null {
  const parsed = parseNote(text);
  let body = parsed.source.body;
  let cursor = 0;
  for (const [written, original] of entry.links) {
    const i = body.indexOf(written, cursor);
    if (i < 0) continue;
    body = body.slice(0, i) + original + body.slice(i + written.length);
    cursor = i + original.length;
  }
  let out = serializeNote({ ...parsed.source, body });
  if (entry.tags) {
    const tags = parsed.entries.find((e) => e.key === "tags");
    if (tags?.value.kind === "seq") {
      const items: string[] = [];
      for (const item of tags.value.items) if (item.kind === "scalar") items.push(item.text);
      const topics = parsed.metadata.known.topics ?? [];
      if (sameList(normalizeTopics(items), topics))
        out = out.slice(0, tags.from) + out.slice(tags.to);
    }
  }
  return out;
}

/** Restores the Postapad-made notes of `files`; everything it used up is `consumed`. */
export function restoreNotes(files: readonly SourceFile[]): Prebuilt {
  const notes: ConvertedNote[] = [];
  const consumed = new Set<string>();
  const skipped: SkippedFile[] = [];
  const byPath = new Map(files.map((f) => [f.path, f]));
  const seen = new Set<string>();
  // Files by their upper-cased folder, built once: a restore map with many notes never rescans every file.
  const byDir = new Map<string, SourceFile[]>();
  for (const f of files) {
    const dir = f.path.slice(0, f.path.lastIndexOf("/") + 1).toUpperCase();
    const list = byDir.get(dir);
    if (list) list.push(f);
    else byDir.set(dir, [f]);
  }
  const maps = files
    .filter((f) => f.path === RESTORE_MAP_NAME || f.path.endsWith(`/${RESTORE_MAP_NAME}`))
    .sort((a, b) => cmpPath(a.path, b.path));
  for (const mapFile of maps) {
    consumed.add(mapFile.path);
    const base = mapFile.path.slice(0, mapFile.path.length - RESTORE_MAP_NAME.length);
    const raw = decodeUtf8(mapFile.bytes);
    if (raw === null) {
      skipped.push({ path: mapFile.path, reason: "invalid-utf8" });
      continue;
    }
    let map: unknown;
    try {
      map = JSON.parse(raw);
    } catch {
      skipped.push({ path: mapFile.path, reason: "invalid-json" });
      continue;
    }
    const m = map as { version?: unknown; notes?: unknown } | null;
    if (
      typeof m !== "object" ||
      m?.version !== 1 ||
      typeof m.notes !== "object" ||
      m.notes === null
    ) {
      skipped.push({ path: mapFile.path, reason: "invalid-json" });
      continue;
    }
    for (const [zipPath, rawEntry] of Object.entries(m.notes as Record<string, unknown>)) {
      const entry = readEntry(rawEntry);
      const file = byPath.get(base + zipPath);
      if (entry === null || file === undefined || consumed.has(file.path)) continue;
      const text = decodeUtf8(file.bytes);
      if (text === null) continue;
      const parsed = parseNote(text);
      const id = entry.id.toUpperCase();
      if (
        parsed.id === null ||
        !sameUlid(parsed.id, id) ||
        !parsed.entries.some((e) => e.key === "postapad") ||
        seen.has(id)
      ) {
        continue;
      }
      const restored = restoreText(text, entry);
      if (restored === null) continue;
      seen.add(id);
      consumed.add(file.path);
      const prefix = `${base}attachments/${id}/`;
      const attachments: ConvertedAttachment[] = (byDir.get(prefix.toUpperCase()) ?? [])
        .filter((f) => f.path.length > prefix.length && !consumed.has(f.path))
        .sort((a, b) => cmpPath(a.path, b.path))
        .map((f) => ({ name: baseOf(f.path), bytes: f.bytes, sourcePath: f.path }));
      for (const a of attachments) consumed.add(a.sourcePath);
      notes.push({
        id: id as Ulid,
        sourcePath: file.path,
        group: dirOf(zipPath),
        text: restored,
        trashed: false,
        attachments,
      });
    }
  }
  return { notes, consumed, skipped };
}
