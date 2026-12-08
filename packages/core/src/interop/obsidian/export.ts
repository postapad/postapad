// Obsidian export (docs/IMPORT-EXPORT.md, section 7): notes and attachments as a vault, plus the restore map.
import { matchAttachment } from "../../attachments/names";
import { collisionKey } from "../../format/filename";
import { formatMetadataValue } from "../../format/edit";
import { parseNote, serializeNote } from "../../format/parse";
import { findLinks } from "../../links/find";
import { formatEmbed } from "../../links/syntax";
import { encodeUtf8 } from "../common";
import type { ExportedFile, ExportNote, ExportResult } from "../types";
import { RESTORE_MAP_NAME } from "./restore";

const MD_EXT = /\.md$/iu;

/** Index of the first `ch` in `s` that no backslash escapes, or -1. */
function unescapedIndex(s: string, ch: string): number {
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === ch) return i;
  }
  return -1;
}

/** `inner` of a link or embed with its target replaced; anchor and text are copied as written. */
function retarget(inner: string, target: string): string {
  const bar = unescapedIndex(inner, "|");
  const left = bar < 0 ? inner : inner.slice(0, bar);
  const rest = bar < 0 ? "" : inner.slice(bar);
  const hash = unescapedIndex(left, "#");
  return target + (hash < 0 ? "" : left.slice(hash)) + rest;
}

interface Edit {
  readonly from: number;
  readonly to: number;
  readonly written: string;
}

export function exportObsidian(notes: readonly ExportNote[]): ExportResult {
  const pathOf = (n: ExportNote): string =>
    n.group === "" ? n.fileName : `${n.group}/${n.fileName}`;
  const stemOf = (n: ExportNote): string => n.fileName.replace(MD_EXT, "");
  const byId = new Map(notes.map((n) => [n.id.toUpperCase(), n]));
  const stemCount = new Map<string, number>();
  for (const n of notes) {
    const k = collisionKey(stemOf(n));
    stemCount.set(k, (stemCount.get(k) ?? 0) + 1);
  }
  const targetOf = (n: ExportNote): string =>
    (stemCount.get(collisionKey(stemOf(n))) ?? 0) > 1 ? pathOf(n).replace(MD_EXT, "") : stemOf(n);
  const attachmentCount = new Map<string, number>();
  for (const n of notes) {
    for (const a of n.attachments) {
      const k = collisionKey(a.name);
      attachmentCount.set(k, (attachmentCount.get(k) ?? 0) + 1);
    }
  }

  const files: ExportedFile[] = [];
  const attachments: ExportedFile[] = [];
  const map: Record<string, { id: string; tags: boolean; links: [string, string][] }> = {};
  for (const n of notes) {
    const parsed = parseNote(n.text);
    const body = parsed.source.body;
    const links = findLinks(body);
    const edits: Edit[] = [];
    for (const l of links.notes) {
      if (l.target.kind !== "id") continue;
      const to = byId.get(l.target.id);
      if (to)
        edits.push({
          from: l.from,
          to: l.to,
          written: `[[${retarget(body.slice(l.from + 2, l.to - 2), targetOf(to))}]]`,
        });
    }
    for (const e of links.noteEmbeds) {
      const to = byId.get(e.id);
      if (to)
        edits.push({
          from: e.from,
          to: e.to,
          written: `![[${retarget(body.slice(e.from + 3, e.to - 2), targetOf(to))}]]`,
        });
    }
    const own = n.attachments.map((a) => a.name);
    for (const e of links.embeds) {
      const stored = matchAttachment(e.name, own);
      if (stored !== null && (attachmentCount.get(collisionKey(stored)) ?? 0) > 1) {
        edits.push({
          from: e.from,
          to: e.to,
          written: formatEmbed(`attachments/${n.id}/${stored}`),
        });
      }
    }
    edits.sort((a, b) => a.from - b.from);
    const pairs: [string, string][] = [];
    let newBody = "";
    let at = 0;
    for (const e of edits) {
      if (e.from < at) continue;
      const original = body.slice(e.from, e.to);
      newBody += body.slice(at, e.from) + e.written;
      pairs.push([e.written, original]);
      at = e.to;
    }
    newBody += body.slice(at);

    let text = serializeNote({ ...parsed.source, body: newBody });
    let addedTags = false;
    const topics = parsed.metadata.known.topics ?? [];
    const topicsEntry = parsed.entries.find((e) => e.key === "topics");
    if (topicsEntry && topics.length > 0 && !parsed.entries.some((e) => e.key === "tags")) {
      const list = formatMetadataValue("topics", topics);
      if (list !== null) {
        text =
          text.slice(0, topicsEntry.to) +
          `tags: ${list}${topicsEntry.eol}` +
          text.slice(topicsEntry.to);
        addedTags = true;
      }
    }
    const path = pathOf(n);
    files.push({ path, bytes: encodeUtf8(text) });
    map[path] = { id: n.id, tags: addedTags, links: pairs };
    for (const a of n.attachments) {
      attachments.push({ path: `attachments/${n.id}/${a.name}`, bytes: a.bytes });
    }
  }
  const mapText = `${JSON.stringify({ version: 1, notes: map }, null, 2)}\n`;
  return {
    files: [...files, ...attachments, { path: RESTORE_MAP_NAME, bytes: encodeUtf8(mapText) }],
    lossy: {},
  };
}
