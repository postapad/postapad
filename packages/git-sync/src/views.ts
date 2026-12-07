// A git tree seen as notes and files (docs/GIT-SYNC.md section 3): the base tree and the remote head's tree.
// Notes are matched by id, so a `.md` path is read (once per blob id) unless the base index already knows it.

import { displayTitle, parseNote } from "@postapad/core";
import { utf8Decode } from "./bytes";
import { attachmentKey } from "./local";
import {
  GIT_SKIPPED_PATH,
  VAULT_JSON_PATH,
  classifyRepoPath,
  noteIdOfPath,
  splitNotePath,
} from "./paths";
import type { BaseIndexEntry } from "./state";
import type { GitFileMode, GitSha } from "./transport";

export interface ViewFile {
  readonly path: string;
  readonly sha: GitSha;
  readonly mode: GitFileMode;
  readonly size: number;
}

/** A note on one side. `group` of a trashed note is unknown here (it is in `trash.json`). */
export interface NoteInfo {
  readonly id: string;
  readonly path: string;
  readonly sha: GitSha;
  readonly trashed: boolean;
  readonly group: string;
  readonly title: string | null;
}

export interface ViewAttachment {
  readonly noteId: string;
  readonly name: string;
  readonly path: string;
  readonly sha: GitSha;
  readonly trashed: boolean;
}

export interface TreeView {
  readonly files: Map<string, ViewFile>;
  readonly notes: Map<string, NoteInfo>;
  readonly attachments: Map<string, ViewAttachment>;
  /** `.md` paths in note locations that are not notes (and the losers of a duplicate id). Never touched. */
  readonly foreign: Set<string>;
  readonly duplicates: { noteId: string; path: string; otherPath: string }[];
  readonly entries: BaseIndexEntry[];
}

export const emptyView = (): TreeView => ({
  files: new Map(),
  notes: new Map(),
  attachments: new Map(),
  foreign: new Set(),
  duplicates: [],
  entries: [],
});

/**
 * `known` is the base index: an entry with the same path and blob id gives the note id and title without
 * reading the blob. `prefer` names the path that stays the note when an id appears twice (section 3.2).
 */
export async function buildView(
  files: readonly ViewFile[],
  known: ReadonlyMap<string, BaseIndexEntry>,
  prefer: ReadonlyMap<string, string>,
  fetchBlob: (sha: GitSha) => Promise<Uint8Array>,
): Promise<TreeView> {
  const view = emptyView();
  const candidates = new Map<string, { path: string; sha: GitSha; title: string }[]>();
  const noteMeta = new Map<string, { noteId: string | null; title: string | null }>();
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const f of sorted) {
    view.files.set(f.path, f);
    const kind = classifyRepoPath(f.path);
    switch (kind) {
      case "note": {
        const k = known.get(f.path);
        let meta: { noteId: string | null; title: string | null };
        if (k?.sha === f.sha) meta = { noteId: k.noteId, title: k.title };
        else {
          const text = utf8Decode(await fetchBlob(f.sha));
          const parsed = text === null ? null : parseNote(text);
          meta =
            parsed?.id == null
              ? { noteId: null, title: null }
              : { noteId: parsed.id, title: displayTitle(parsed) };
        }
        noteMeta.set(f.path, meta);
        if (meta.noteId === null) view.foreign.add(f.path);
        else {
          const list = candidates.get(meta.noteId) ?? [];
          list.push({ path: f.path, sha: f.sha, title: meta.title ?? "" });
          candidates.set(meta.noteId, list);
        }
        break;
      }
      case "trash-note": {
        const id = noteIdOfPath(f.path)!;
        const k = known.get(f.path);
        // A trashed note whose bytes are not UTF-8 text is never pulled or rewritten.
        if (k?.sha !== f.sha && utf8Decode(await fetchBlob(f.sha)) === null) {
          view.foreign.add(f.path);
          break;
        }
        view.notes.set(id, { id, path: f.path, sha: f.sha, trashed: true, group: "", title: null });
        break;
      }
      case "attachment":
      case "trash-attachment": {
        const id = noteIdOfPath(f.path)!;
        const name = f.path.slice(f.path.indexOf(id) + id.length + 1);
        view.attachments.set(attachmentKey(id, name), {
          noteId: id,
          name,
          path: f.path,
          sha: f.sha,
          trashed: kind === "trash-attachment",
        });
        break;
      }
      default:
        if (f.path === GIT_SKIPPED_PATH || f.path === VAULT_JSON_PATH) break;
    }
  }
  for (const [id, list] of candidates) {
    list.sort((a, b) => (a.path < b.path ? -1 : 1));
    const want = prefer.get(id);
    const win = list.find((c) => c.path === want) ?? list[0]!;
    view.notes.set(id, {
      id,
      path: win.path,
      sha: win.sha,
      trashed: false,
      group: splitNotePath(win.path).group,
      title: win.title,
    });
    for (const c of list) {
      if (c === win) continue;
      view.foreign.add(c.path);
      view.duplicates.push({ noteId: id, path: win.path, otherPath: c.path });
      noteMeta.set(c.path, { noteId: null, title: null });
    }
  }
  for (const f of sorted) {
    const kind = classifyRepoPath(f.path);
    let noteId: string | null = null;
    let title: string | null = null;
    if (kind === "note") {
      const m = noteMeta.get(f.path)!;
      noteId = m.noteId;
      title = m.title;
    } else if (kind === "trash-note") noteId = noteIdOfPath(f.path);
    view.entries.push({ path: f.path, sha: f.sha, mode: f.mode, size: f.size, noteId, title });
  }
  return view;
}

/** Index entries as view files (the base tree). */
export const filesOfIndex = (entries: readonly BaseIndexEntry[]): ViewFile[] =>
  entries.map((e) => ({ path: e.path, sha: e.sha, mode: e.mode, size: e.size }));
