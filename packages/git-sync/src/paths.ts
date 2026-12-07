// Path mapping between notes and repository paths (docs/GIT-SYNC.md section 3).

import {
  NOTE_EXTENSION,
  checkFolderVaultFileName,
  VAULT_FILE_NAMES,
  type SkillVaultFileName,
  fileNameFor,
  resolveCollision,
  type FileNameSource,
  type FilenameStrategy,
} from "@postapad/core";
import { NEVER_COMMITTED, type RepoPathKind } from "./layout";

export const POSTAPAD_DIR = ".postapad";
export const ATTACHMENTS_DIR = "attachments";
export const VAULT_JSON_PATH = ".postapad/vault.json";
export const GIT_SKIPPED_PATH = ".postapad/git-skipped.json";
export const GITIGNORE_PATH = ".gitignore";
const TRASH_NOTES = ".postapad/trash/notes/";
const TRASH_ATTACHMENTS = ".postapad/trash/attachments/";
const BLOBS = ".postapad/blobs/";
const SKILLS = ".postapad/skills/";
const SKILL_FILE = /^[a-z0-9][a-z0-9-]{0,39}\.md$/;

/**
 * `skills/<id>.md` for a repo path `.postapad/skills/<id>.md`; `null` for any other path, including a name core's
 * vault file rules refuse (such a file is never written locally, so it is kept in the tree untouched).
 */
export function skillNameOfPath(path: string): SkillVaultFileName | null {
  if (!path.startsWith(SKILLS)) return null;
  const name = `skills/${path.slice(SKILLS.length)}`;
  if (!SKILL_FILE.test(path.slice(SKILLS.length))) return null;
  try {
    checkFolderVaultFileName(name);
  } catch {
    return null;
  }
  return name as SkillVaultFileName;
}

/** Repo path of a skill vault file name. */
export const skillRepoPath = (name: SkillVaultFileName): string => `${POSTAPAD_DIR}/${name}`;

/** True for a vault file name in the skills folder. */
export const isSkillVaultName = (name: string): name is SkillVaultFileName =>
  name.startsWith("skills/") && SKILL_FILE.test(name.slice("skills/".length));

/** True when the engine never commits, pulls or deletes the path (`NEVER_COMMITTED`). */
export function isNeverCommitted(path: string): boolean {
  return NEVER_COMMITTED.some((e) => (e.endsWith("/") ? path.startsWith(e) : path === e));
}

/** True for a `.md` path in a note location: outside `attachments/` and dot folders. */
export function isNoteLocation(path: string): boolean {
  if (!path.toLowerCase().endsWith(NOTE_EXTENSION) || path.startsWith("/")) return false;
  const segs = path.split("/");
  if (segs.some((s) => s === "")) return false;
  if (segs[0] === ATTACHMENTS_DIR) return false;
  return !segs.some((s) => s.startsWith("."));
}

/** `<ID>/<rest>` with a non-empty id and one more segment; `null` otherwise. */
function idAndName(rest: string): { id: string; name: string } | null {
  const i = rest.indexOf("/");
  if (i <= 0 || i === rest.length - 1) return null;
  return { id: rest.slice(0, i), name: rest.slice(i + 1) };
}

/**
 * The kind a path has by its location alone. A `.md` path in a note location is reported as `note`;
 * the caller downgrades it to `foreign` when the content is not a note or the id is a duplicate.
 */
export function classifyRepoPath(path: string): RepoPathKind {
  if (isNeverCommitted(path)) return "ignored";
  if (path === GITIGNORE_PATH) return "gitignore";
  if (path === VAULT_JSON_PATH) return "vault-json";
  if (path.startsWith(ATTACHMENTS_DIR + "/")) {
    return idAndName(path.slice(ATTACHMENTS_DIR.length + 1)) ? "attachment" : "other";
  }
  if (path.startsWith(TRASH_NOTES)) {
    const p = idAndName(path.slice(TRASH_NOTES.length));
    if (!p || p.name.includes("/")) return "other";
    return p.name === "trash.json" ? "trash-meta" : "trash-note";
  }
  if (path.startsWith(TRASH_ATTACHMENTS)) {
    return idAndName(path.slice(TRASH_ATTACHMENTS.length)) ? "trash-attachment" : "other";
  }
  if (path.startsWith(BLOBS)) {
    const f = path.slice(BLOBS.length);
    return f.length > ".json".length && f.endsWith(".json") && !f.includes("/")
      ? "blob-meta"
      : "other";
  }
  if (path.startsWith(SKILLS)) return skillNameOfPath(path) ? "skill-file" : "other";
  if (path.startsWith(POSTAPAD_DIR + "/")) {
    const name = path.slice(POSTAPAD_DIR.length + 1);
    return (VAULT_FILE_NAMES as readonly string[]).includes(name) ? "vault-file" : "other";
  }
  return isNoteLocation(path) ? "note" : "other";
}

/** Repo path of a live note: `<group>/<file name>` (the root group is `""`). */
export function notePath(group: string, fileName: string): string {
  return group === "" ? fileName : `${group}/${fileName}`;
}

/** Splits a note path into its group and file name. */
export function splitNotePath(path: string): { group: string; fileName: string } {
  const i = path.lastIndexOf("/");
  return i < 0
    ? { group: "", fileName: path }
    : { group: path.slice(0, i), fileName: path.slice(i + 1) };
}

export const trashNotePath = (noteId: string, fileName: string): string =>
  `${TRASH_NOTES}${noteId}/${fileName}`;
export const trashMetaPath = (noteId: string): string => `${TRASH_NOTES}${noteId}/trash.json`;
export const attachmentPath = (noteId: string, name: string): string =>
  `${ATTACHMENTS_DIR}/${noteId}/${name}`;
export const trashAttachmentPath = (noteId: string, name: string): string =>
  `${TRASH_ATTACHMENTS}${noteId}/${name}`;
export const blobMetaPath = (noteId: string): string => `${BLOBS}${noteId}.json`;

/** The note id of a path of the id-keyed kinds (attachment, trash, blob meta); `null` for others. */
export function noteIdOfPath(path: string): string | null {
  switch (classifyRepoPath(path)) {
    case "attachment":
      return idAndName(path.slice(ATTACHMENTS_DIR.length + 1))!.id;
    case "trash-note":
    case "trash-meta":
      return idAndName(path.slice(TRASH_NOTES.length))!.id;
    case "trash-attachment":
      return idAndName(path.slice(TRASH_ATTACHMENTS.length))!.id;
    case "blob-meta":
      return path.slice(BLOBS.length, -".json".length);
    default:
      return null;
  }
}

/**
 * The path a web note gets when its group or title changed since the base (section 3.2): the core
 * file name for the vault's strategy, resolved against the other note files of the folder.
 * `siblings` are the file names already in `group` (the note's own current file excluded by `own`).
 */
export function webNotePath(
  group: string,
  source: FileNameSource,
  strategy: FilenameStrategy,
  siblings: Iterable<string>,
  own?: string | null,
): string {
  return notePath(group, resolveCollision(fileNameFor(source, strategy), siblings, own));
}
