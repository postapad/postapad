// Push planning (docs/GIT-SYNC.md sections 5.5 and 8): which paths the commit changes, which files
// are left out for size, and how the changes are split into tree requests.

import { utf8Length } from "@postapad/core";
import { utf8Bytes, compareCodeUnits } from "./bytes";
import type { GitHasher } from "./engine";
import { blobMetaJson, gitSkippedJson, parseBlobMeta, parseGitSkipped } from "./derived";
import {
  GITIGNORE_LINES,
  MAX_COMMIT_FILE_BYTES,
  PUSH_CHUNK_MAX_BYTES,
  PUSH_CHUNK_MAX_FILES,
  WARN_COMMIT_FILE_BYTES,
} from "./layout";
import {
  GITIGNORE_PATH,
  GIT_SKIPPED_PATH,
  VAULT_JSON_PATH,
  attachmentPath,
  classifyRepoPath,
  isNeverCommitted,
  noteIdOfPath,
  trashAttachmentPath,
} from "./paths";
import type { PushPlan, SkippedFile } from "./plan";
import type { GitSha, TreeChange } from "./transport";

/** A local file in committed form. `text` set: sent inline; absent: a binary sent by blob id. */
export interface LocalFile {
  readonly path: string;
  readonly sha: GitSha;
  readonly size: number;
  readonly text?: string;
}

export interface PushInput {
  readonly parent: GitSha | null;
  readonly baseTree: GitSha | null;
  /** The save time (`Clock.isoNow()`). */
  readonly message: string;
  /** The local vault in committed form (derived files included). */
  readonly local: readonly LocalFile[];
  /** The remote head's tree after the pull, `path -> blob id`; empty for an empty repo. */
  readonly remote: ReadonlyMap<string, GitSha>;
  /** Text of the remote `.postapad/git-skipped.json`, if any. */
  readonly remoteSkippedText: string | null;
  /** Paths of the base tree; a remote path is deleted only when it was there (deleted since the base). */
  readonly basePaths: ReadonlySet<string>;
  /** Paths never deleted (foreign `.md` files). */
  readonly keep?: ReadonlySet<string>;
  /** True when the vault has no base yet: `.gitignore` is written when the repo has none. */
  readonly firstPush: boolean;
  /** Skipped paths this device added at its last sync (section 8), from its sync state. */
  readonly ownSkipped: ReadonlySet<string>;
  readonly hasher: GitHasher;
}

export interface PushBuild {
  /** `null` when the commit would change nothing. */
  readonly plan: PushPlan | null;
  /** Binary files to upload (`createBlob`) before the tree request: their blob id is not in the remote. */
  readonly uploads: readonly { readonly path: string; readonly sha: GitSha }[];
  /** Committed files over the warning size. */
  readonly warnings: readonly { readonly path: string; readonly size: number }[];
  /** Paths this device skips now: keep in the sync state as `ownSkipped`. */
  readonly ownSkipped: ReadonlySet<string>;
}

const DELETABLE = new Set([
  "note",
  "attachment",
  "trash-note",
  "trash-meta",
  "trash-attachment",
  "blob-meta",
  "vault-file",
  "skill-file",
]);

async function textFile(path: string, text: string, hasher: GitHasher): Promise<LocalFile> {
  const bytes = utf8Bytes(text);
  return { path, sha: await hasher.blobSha(bytes), size: bytes.length, text };
}

/** Builds the commit of one push round. */
export async function buildPush(input: PushInput): Promise<PushBuild> {
  const { remote, hasher } = input;
  const all = new Map<string, LocalFile>();
  for (const f of input.local) {
    if (isNeverCommitted(f.path) || f.path === GIT_SKIPPED_PATH) continue;
    // A remote .gitignore and vault.json are never rewritten (sections 2 and 3.3).
    if ((f.path === GITIGNORE_PATH || f.path === VAULT_JSON_PATH) && remote.has(f.path)) continue;
    all.set(f.path, f);
  }

  // Size limits (section 8).
  const skipped: SkippedFile[] = [];
  const warnings: { path: string; size: number }[] = [];
  for (const f of all.values()) {
    if (f.size > MAX_COMMIT_FILE_BYTES)
      skipped.push({ path: f.path, size: f.size, reason: "too-large" });
    else if (f.size > WARN_COMMIT_FILE_BYTES) warnings.push({ path: f.path, size: f.size });
  }
  skipped.sort((a, b) => compareCodeUnits(a.path, b.path));
  warnings.sort((a, b) => compareCodeUnits(a.path, b.path));
  const skipSet = new Set(skipped.map((s) => s.path));

  const files = new Map<string, LocalFile>();
  for (const f of all.values()) if (!skipSet.has(f.path)) files.set(f.path, f);

  // A skipped attachment's entry is left out of the committed blobs metadata.
  if (skipSet.size > 0) {
    for (const f of [...files.values()]) {
      if (classifyRepoPath(f.path) !== "blob-meta" || f.text === undefined) continue;
      const id = noteIdOfPath(f.path)!;
      const entries = parseBlobMeta(f.text);
      let changed = false;
      for (const name of [...entries.keys()]) {
        if (skipSet.has(attachmentPath(id, name)) || skipSet.has(trashAttachmentPath(id, name))) {
          entries.delete(name);
          changed = true;
        }
      }
      if (!changed) continue;
      const text = blobMetaJson(entries);
      if (text === null) files.delete(f.path);
      else files.set(f.path, await textFile(f.path, text, hasher));
    }
  }

  // git-skipped.json: entries of other devices stay, this device's are replaced (section 8).
  const entries = new Map<string, number>();
  for (const [p, size] of parseGitSkipped(input.remoteSkippedText)) {
    if (!input.ownSkipped.has(p)) entries.set(p, size);
  }
  for (const s of skipped) entries.set(s.path, s.size);
  const skippedText = gitSkippedJson(entries);
  if (skippedText !== null)
    files.set(GIT_SKIPPED_PATH, await textFile(GIT_SKIPPED_PATH, skippedText, hasher));

  if (input.firstPush && !remote.has(GITIGNORE_PATH) && !files.has(GITIGNORE_PATH)) {
    files.set(
      GITIGNORE_PATH,
      await textFile(GITIGNORE_PATH, GITIGNORE_LINES.join("\n") + "\n", hasher),
    );
  }

  const changes: TreeChange[] = [];
  const uploads: { path: string; sha: GitSha }[] = [];
  const remoteShas = new Set(remote.values());
  for (const f of files.values()) {
    if (remote.get(f.path) === f.sha) continue;
    if (f.text !== undefined) changes.push({ path: f.path, mode: "100644", text: f.text });
    else {
      changes.push({ path: f.path, mode: "100644", sha: f.sha });
      if (!remoteShas.has(f.sha)) uploads.push({ path: f.path, sha: f.sha });
    }
  }
  for (const path of remote.keys()) {
    if (files.has(path) || all.has(path) || input.keep?.has(path)) continue;
    if (!input.basePaths.has(path)) continue;
    const kind = classifyRepoPath(path);
    if (DELETABLE.has(kind) || path === GIT_SKIPPED_PATH) changes.push({ path, delete: true });
  }
  changes.sort((a, b) => compareCodeUnits(a.path, b.path));
  uploads.sort((a, b) => compareCodeUnits(a.path, b.path));

  const ownSkipped = new Set(skipSet);
  if (changes.length === 0) return { plan: null, uploads: [], warnings, ownSkipped };
  return {
    plan: {
      parent: input.parent,
      baseTree: input.baseTree,
      changes,
      skipped,
      message: input.message,
    },
    uploads,
    warnings,
    ownSkipped,
  };
}

/**
 * Splits changes into tree requests of at most `PUSH_CHUNK_MAX_FILES` files or `PUSH_CHUNK_MAX_BYTES`
 * inline bytes each (a single larger file goes alone). Order is kept; the requests are chained through
 * `baseTree` by the push.
 */
export function chunkTreeChanges(
  changes: readonly TreeChange[],
  maxFiles: number = PUSH_CHUNK_MAX_FILES,
  maxBytes: number = PUSH_CHUNK_MAX_BYTES,
): TreeChange[][] {
  const chunks: TreeChange[][] = [];
  let cur: TreeChange[] = [];
  let bytes = 0;
  for (const c of changes) {
    const n = "text" in c ? utf8Length(c.text) : 0;
    if (cur.length > 0 && (cur.length >= maxFiles || bytes + n > maxBytes)) {
      chunks.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(c);
    bytes += n;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}
