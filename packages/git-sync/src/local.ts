// The local vault as the sync sees it: notes, attachments and `labels.json` read through `StorageBackend`,
// with git blob ids (cached by what changes them) and the repo paths they have in committed form
// (docs/GIT-SYNC.md sections 3 and 5.2 step 4).

import {
  resolveCollision,
  fileNameFor,
  isStorageError,
  type FilenameStrategy,
  type NoteSummary,
  type SkillVaultFileName,
  type StorageBackend,
} from "@postapad/core";
import { utf8Bytes } from "./bytes";
import type { GitHasher, GitSyncDeps } from "./engine";
import { MAX_COMMIT_FILE_BYTES } from "./layout";
import {
  attachmentPath,
  notePath,
  splitNotePath,
  trashAttachmentPath,
  trashNotePath,
} from "./paths";
import type { GitSha } from "./transport";
import type { BlobIdCacheEntry } from "./state";

export interface LocalNote {
  readonly summary: NoteSummary;
  readonly id: string;
  readonly trashed: boolean;
  readonly group: string;
  readonly title: string;
  /** Git blob id of the exact text. */
  readonly sha: GitSha;
}

export interface LocalAttachment {
  readonly noteId: string;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly trashed: boolean;
  readonly modifiedAt: number;
  /** When the attachment went to the trash (the storage's own time, as the sidecar writes it to `blobs/<ID>.json`). */
  readonly trashedAt: number | null;
  /** `""` for a file over the commit size limit (never read or hashed). */
  readonly sha: GitSha;
}

export interface LocalSnapshot {
  readonly notes: ReadonlyMap<string, LocalNote>;
  readonly attachments: ReadonlyMap<string, LocalAttachment>;
  readonly labels: { readonly text: string; readonly rev: string; readonly sha: GitSha } | null;
  /** Skill files (`skills/<id>.md`) the vault holds, by name. */
  readonly skills: ReadonlyMap<
    SkillVaultFileName,
    { readonly text: string; readonly rev: string; readonly sha: GitSha }
  >;
  /** Skill files whose bytes are not UTF-8 text: left alone on both sides. */
  readonly skillsReadOnly: ReadonlySet<SkillVaultFileName>;
  /** Texts read while hashing (cache misses); `noteText` reads the rest. */
  readonly texts: Map<string, string>;
}

export const attachmentKey = (noteId: string, name: string): string => `${noteId}\0${name}`;

/** The text of a local note. */
export async function noteText(
  storage: StorageBackend,
  snap: LocalSnapshot,
  id: string,
): Promise<string> {
  const have = snap.texts.get(id);
  if (have !== undefined) return have;
  const text = (await storage.read(id)).text;
  snap.texts.set(id, text);
  return text;
}

const READ_BATCH = 200;

export async function readSnapshot(deps: GitSyncDeps, step: () => void): Promise<LocalSnapshot> {
  const { storage, state, vaultId } = deps;
  const live = await storage.list({ in: "notes" });
  step();
  const trash = await storage.list({ in: "trash" });
  const all = [...live, ...trash].sort((a, b) => (a.id < b.id ? -1 : 1));
  const cached = await state.getBlobIds(
    vaultId,
    all.map((s) => `note:${s.id}:${s.rev}`),
  );
  const texts = new Map<string, string>();
  const shas = new Map<string, GitSha>();
  const fresh: BlobIdCacheEntry[] = [];
  const misses: string[] = [];
  for (const s of all) {
    const hit = cached.get(`note:${s.id}:${s.rev}`);
    if (hit !== undefined) shas.set(s.id, hit);
    else misses.push(s.id);
  }
  for (let i = 0; i < misses.length; i += READ_BATCH) {
    step();
    const recs = await storage.readMany(misses.slice(i, i + READ_BATCH));
    for (const [j, got] of recs.entries()) {
      let r = got;
      if (r === null) {
        // Confirm with a single read before treating the note as purged.
        try {
          r = await storage.read(misses[i + j]!);
        } catch (e) {
          if (isStorageError(e, "not-found")) continue;
          throw e;
        }
      }
      texts.set(r.id, r.text);
      const sha = await deps.hasher.blobSha(utf8Bytes(r.text));
      shas.set(r.id, sha);
      fresh.push({ key: `note:${r.id}:${r.rev}`, sha });
    }
  }
  const notes = new Map<string, LocalNote>();
  for (const s of all) {
    const sha = shas.get(s.id);
    if (sha === undefined) continue; // purged between list and read
    notes.set(s.id, {
      summary: s,
      id: s.id,
      trashed: s.trashedAt !== null,
      group: s.group,
      title: s.title ?? "",
      sha,
    });
  }

  const attachments = new Map<string, LocalAttachment>();
  if (storage.capabilities.blobs) {
    const pending: {
      noteId: string;
      info: Awaited<ReturnType<StorageBackend["listBlobs"]>>[number];
    }[] = [];
    for (const n of notes.values()) {
      step();
      for (const info of await storage.listBlobs(n.id, { includeTrashed: true })) {
        pending.push({ noteId: n.id, info });
      }
    }
    const keys = pending.map((p) => blobKey(p.noteId, p.info));
    const known = await state.getBlobIds(vaultId, keys);
    for (const { noteId, info } of pending) {
      const key = blobKey(noteId, info);
      let sha = known.get(key);
      if (sha === undefined) {
        if (info.size > MAX_COMMIT_FILE_BYTES) sha = "";
        else {
          step();
          sha = await deps.hasher.blobSha(await storage.getBlob(noteId, info.name));
          fresh.push({ key, sha });
        }
      }
      attachments.set(attachmentKey(noteId, info.name), {
        noteId,
        name: info.name,
        type: info.type,
        size: info.size,
        trashed: info.trashedAt !== null,
        modifiedAt: info.modifiedAt,
        trashedAt: info.trashedAt,
        sha,
      });
    }
  }

  let labels: LocalSnapshot["labels"] = null;
  if (storage.capabilities.vaultFiles) {
    try {
      const rec = await storage.readVaultFile("labels.json");
      if (rec.readOnly === null) {
        const key = `vault:labels.json:${rec.rev}`;
        let sha = (await state.getBlobIds(vaultId, [key])).get(key);
        if (sha === undefined) {
          sha = await deps.hasher.blobSha(utf8Bytes(rec.text));
          fresh.push({ key, sha });
        }
        labels = { text: rec.text, rev: rec.rev, sha };
      }
    } catch (e) {
      if (!isStorageError(e, "not-found")) throw e;
    }
  }
  const skills = new Map<SkillVaultFileName, { text: string; rev: string; sha: GitSha }>();
  const skillsReadOnly = new Set<SkillVaultFileName>();
  if (storage.capabilities.vaultFiles) {
    step();
    const recs = await storage.listVaultFiles("skills");
    const keys = recs.map((r) => `vault:${r.name}:${r.rev}`);
    const known = await state.getBlobIds(vaultId, keys);
    for (const [i, rec] of recs.entries()) {
      const name = rec.name as SkillVaultFileName;
      if (rec.readOnly !== null) {
        skillsReadOnly.add(name);
        continue;
      }
      let sha = known.get(keys[i]!);
      if (sha === undefined) {
        sha = await deps.hasher.blobSha(utf8Bytes(rec.text));
        fresh.push({ key: keys[i]!, sha });
      }
      skills.set(name, { text: rec.text, rev: rec.rev, sha });
    }
  }
  if (fresh.length > 0) await state.putBlobIds(vaultId, fresh);
  return { notes, attachments, labels, skills, skillsReadOnly, texts };
}

function blobKey(noteId: string, info: { name: string; size: number; modifiedAt: number }): string {
  return `blob:${noteId}:${info.name}:${info.size}:${info.modifiedAt}`;
}

/** What a path reference says about a note on the remote (or, failing that, the base). */
export interface PathRef {
  readonly path: string;
  readonly title: string | null;
  readonly group: string;
  readonly trashed: boolean;
}

/**
 * Repo paths of the local notes (section 3.2). The desktop uses the real file path. On the web a note keeps the
 * path it has in `refs` while its group and title match; otherwise it gets the core file name for the vault's
 * naming strategy, resolved against the folder's other files.
 */
export function assignNotePaths(
  snap: LocalSnapshot,
  refs: ReadonlyMap<string, PathRef>,
  strategy: FilenameStrategy,
  repoPaths: Iterable<string>,
  fileNames: boolean,
): Map<string, string> {
  const paths = new Map<string, string>();
  const taken = new Map<string, string[]>(); // group -> file names in use
  const reserve = (group: string, fileName: string): void => {
    const list = taken.get(group);
    if (list === undefined) taken.set(group, [fileName]);
    else list.push(fileName);
  };
  for (const p of repoPaths) {
    const { group, fileName } = splitNotePath(p);
    reserve(group, fileName);
  }
  const todo: LocalNote[] = [];
  for (const n of snap.notes.values()) {
    const sp = n.summary.path;
    if (fileNames && sp !== undefined) {
      paths.set(n.id, sp);
      continue;
    }
    const ref = refs.get(n.id);
    if (!n.trashed && ref && !ref.trashed && ref.group === n.group && ref.title === n.title) {
      paths.set(n.id, ref.path);
    } else if (n.trashed && ref) {
      paths.set(n.id, trashNotePath(n.id, splitNotePath(ref.path).fileName));
    } else todo.push(n);
  }
  for (const n of todo) {
    const created = n.summary.metadata.created ?? null;
    const base = fileNameFor(
      { title: n.title, id: n.id, created, modified: n.summary.modifiedAt },
      strategy,
    );
    const own = refs.get(n.id);
    const ownName = own ? splitNotePath(own.path).fileName : null;
    const name = resolveCollision(base, taken.get(n.trashed ? "" : n.group) ?? [], ownName);
    if (n.trashed) paths.set(n.id, trashNotePath(n.id, name));
    else {
      reserve(n.group, name);
      paths.set(n.id, notePath(n.group, name));
    }
  }
  return paths;
}

export function localAttachmentPath(a: LocalAttachment): string {
  return a.trashed ? trashAttachmentPath(a.noteId, a.name) : attachmentPath(a.noteId, a.name);
}

export type { GitHasher };
