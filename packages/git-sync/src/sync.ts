// The sync engine (docs/GIT-SYNC.md section 5): fetch, plan three-way per note and per path, apply through
// `StorageBackend`, push one commit, advance the base. Every step is ordered by `await`; no timer is used.

import {
  FILENAME_STRATEGIES,
  StorageError,
  copyTitle,
  createNoteText,
  isStorageError,
  parseNote,
  splitNoteSource,
  updateMetadata,
  type FilenameStrategy,
  type SkillVaultFileName,
  type Ulid,
} from "@postapad/core";
import { utf8Length } from "./base64";
import { utf8Bytes, utf8Decode } from "./bytes";
import { isLedgerHeadPath, ledgerHeadFile } from "./ledger-anchor";
import { blobMetaJson, parseBlobMeta, stableTrashMeta, trashMetaJson, vaultJson } from "./derived";
import { diffTrees } from "./diff";
import { diff3Merge } from "./diff3";
import type { GitSyncDeps, GitSyncEngine, PendingStatus, SyncOptions } from "./engine";
import { GitSyncError, type GitSyncErrorInfo } from "./errors";
import {
  CONFLICT_TITLE_PREFIX,
  MAX_SYNC_ROUNDS,
  SYNC_LOCK_PREFIX,
  type SyncLockName,
} from "./layout";
import {
  assignNotePaths,
  attachmentKey,
  localAttachmentPath,
  noteText,
  readSnapshot,
  type LocalNote,
  type LocalSnapshot,
  type PathRef,
} from "./local";
import {
  GITIGNORE_PATH,
  GIT_SKIPPED_PATH,
  POSTAPAD_DIR,
  VAULT_JSON_PATH,
  blobMetaPath,
  classifyRepoPath,
  isSkillVaultName,
  noteIdOfPath,
  skillNameOfPath,
  skillRepoPath,
  splitNotePath,
  trashMetaPath,
} from "./paths";
import type { LocalApply } from "./plan";
import { buildPush, chunkTreeChanges, type LocalFile } from "./push";
import type { SyncReport, SyncReportItem } from "./report";
import type { BaseIndex, BaseIndexEntry, SyncBase, SyncState } from "./state";
import type { GitSha, TreeChange } from "./transport";
import {
  buildView,
  emptyView,
  filesOfIndex,
  type NoteInfo,
  type TreeView,
  type ViewFile,
} from "./views";

class CancelledError extends Error {}

const LABELS_PATH = ".postapad/labels.json";
const LABELS_KEY = "labels.json";

/** A note's state on one side as the three-way compares it. */
interface Side {
  readonly path: string;
  readonly sha: GitSha;
  readonly trashed: boolean;
  readonly group: string;
  readonly rev?: string;
}

const sameSide = (a: Side | undefined, b: Side | undefined): boolean =>
  a === undefined || b === undefined
    ? a === b
    : a.trashed === b.trashed && a.sha === b.sha && (a.trashed || a.group === b.group);

const RETRYABLE = new Set(["conflict", "already-exists", "not-found", "trashed", "not-trashed"]);

const CONFLICT_KINDS = new Set<string>([
  "conflict-copy",
  "attachment-conflict-copy",
  "labels-conflict",
  "apply-retry",
]);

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

function errorInfo(e: unknown): GitSyncErrorInfo {
  if (e instanceof GitSyncError) return GitSyncError.from(e);
  if (typeof e === "object" && e !== null && "code" in e && "message" in e) {
    const o = e as GitSyncErrorInfo;
    if (typeof o.code === "string" && typeof o.message === "string") {
      return { code: o.code, message: o.message };
    }
  }
  if (e instanceof StorageError) return { code: "storage", message: `Storage error: ${e.code}` };
  // Never echo an unknown error's message: it may carry note text.
  return { code: "storage", message: "Unexpected error while syncing" };
}

function strategyOf(vaultJsonText: string | null): FilenameStrategy {
  if (vaultJsonText === null) return "title";
  try {
    const v = (JSON.parse(vaultJsonText) as { fileNaming?: unknown }).fileNaming;
    return (FILENAME_STRATEGIES as readonly unknown[]).includes(v)
      ? (v as FilenameStrategy)
      : "title";
  } catch {
    return "title";
  }
}

type ReadBlob = (sha: GitSha) => Promise<Uint8Array>;
/** A blob reader that can also load many blobs ahead in few requests (transport `getBlobs`). */
type BlobReader = ReadBlob & {
  prefetch(shas: readonly GitSha[], check?: () => void): Promise<void>;
};
/** Blob ids handed to one `getBlobs` call; what it returns stays in memory for this sync only. */
const PREFETCH_CHUNK = 1000;

interface LocalBuild {
  readonly files: LocalFile[];
  readonly noteByPath: Map<string, LocalNote>;
}

interface PlanInput {
  st: SyncState;
  snap: LocalSnapshot;
  paths: ReadonlyMap<string, string>;
  base: TreeView;
  remote: TreeView;
  readRemote: ReadBlob;
  items: SyncReportItem[];
  protect: Set<string>;
  /** Notes another window edits: no op is planned for them. */
  held: ReadonlySet<string>;
  /** The remote branch head being merged (`null` only on an empty remote). */
  head: GitSha | null;
}

export function createGitSyncEngine(deps: GitSyncDeps): GitSyncEngine {
  const { storage, transport, hasher, clock, vaultId } = deps;
  const store = deps.state;

  // ---- tree views ----

  async function viewOfIndex(idx: BaseIndex): Promise<TreeView> {
    const known = new Map(idx.entries.map((e) => [e.path, e]));
    return buildView(filesOfIndex(idx.entries), known, new Map(), () => {
      throw new GitSyncError("invalid-response", "The base index is incomplete");
    });
  }

  async function fetchView(
    tree: GitSha,
    known: ReadonlyMap<string, BaseIndexEntry>,
    prefer: ReadonlyMap<string, string>,
    read: ReadBlob,
    check?: () => void,
  ): Promise<TreeView> {
    const t = await transport.getTree(tree);
    const files: ViewFile[] = t.entries
      .filter((e) => e.type === "blob")
      .map((e) => ({ path: e.path, sha: e.sha, mode: e.mode, size: e.size ?? 0 }));
    // The notes the view parses (not in the base index) are read next, one after the other: load them in batches.
    if ("prefetch" in read) {
      await (read as BlobReader).prefetch(
        files
          .filter((f) => {
            const kind = classifyRepoPath(f.path);
            return (kind === "note" || kind === "trash-note") && known.get(f.path)?.sha !== f.sha;
          })
          .map((f) => f.sha),
        check,
      );
    }
    return buildView(files, known, prefer, read);
  }

  async function loadBaseView(st: SyncState): Promise<TreeView> {
    if (st.base === null) return emptyView();
    const idx = await store.loadBaseIndex(vaultId, st.base.commit);
    if (idx !== null) return viewOfIndex(idx);
    const view = await fetchView(st.base.tree, new Map(), new Map(), blobReader());
    // The index is gone: notes the base only kept old entries for (`held`) are not in the tree as the base had them.
    // Leaving them out means "no base": a change on both sides then becomes a conflict copy, never a silent revert.
    const held = new Set(st.base.held ?? []);
    if (held.size === 0) return view;
    const isHeldPath = (path: string): boolean => {
      const n = [...view.notes.values()].find((x) => x.path === path);
      return (n !== undefined && held.has(n.id)) || held.has(noteIdOfPath(path) ?? "");
    };
    for (const id of held) view.notes.delete(id);
    for (const [path] of [...view.files]) if (isHeldPath(path)) view.files.delete(path);
    for (const [k, a] of [...view.attachments]) if (held.has(a.noteId)) view.attachments.delete(k);
    return {
      ...view,
      entries: view.entries.filter(
        (e) => !(e.noteId !== null && held.has(e.noteId)) && !held.has(noteIdOfPath(e.path) ?? ""),
      ),
    };
  }

  function blobReader(): BlobReader {
    const cache = new Map<GitSha, Promise<Uint8Array>>();
    const read = ((sha: GitSha) => {
      let p = cache.get(sha);
      if (p === undefined) {
        p = transport.getBlob(sha);
        cache.set(sha, p);
        p.catch(() => cache.delete(sha));
      }
      return p;
    }) as BlobReader;
    read.prefetch = async (shas, check) => {
      if (!transport.getBlobs) return;
      // The batched read uses the SHA-1 blob ids of GitHub; ids of another length are read one by one.
      const todo = [...new Set(shas)].filter((s) => s.length === 40 && !cache.has(s));
      for (let i = 0; i < todo.length; i += PREFETCH_CHUNK) {
        check?.();
        const got = await transport.getBlobs(todo.slice(i, i + PREFETCH_CHUNK), check);
        for (const [sha, bytes] of got) {
          // A blob counts only when it hashes to its id; anything else is read again one by one.
          if (!cache.has(sha) && (await hasher.blobSha(bytes)) === sha) {
            cache.set(sha, Promise.resolve(bytes));
          }
        }
      }
    };
    return read;
  }

  function pathRefs(remote: TreeView, base: TreeView): Map<string, PathRef> {
    const refs = new Map<string, PathRef>();
    for (const view of [base, remote]) {
      for (const n of view.notes.values()) {
        refs.set(n.id, { path: n.path, title: n.title, group: n.group, trashed: n.trashed });
      }
    }
    return refs;
  }

  // ---- local files in committed form ----

  async function textFile(path: string, text: string): Promise<LocalFile> {
    const bytes = utf8Bytes(text);
    return { path, sha: await hasher.blobSha(bytes), size: bytes.length, text };
  }

  async function buildLocalFiles(
    snap: LocalSnapshot,
    paths: ReadonlyMap<string, string>,
    ctx: {
      protect: ReadonlySet<string>;
      remote: TreeView;
      readRemote: ReadBlob;
      strategy: FilenameStrategy;
      /** The vault has no base yet: a web vault then brings its identity file (never rewritten later). */
      firstPush?: boolean;
    },
  ): Promise<LocalBuild> {
    const files: LocalFile[] = [];
    const noteByPath = new Map<string, LocalNote>();
    const byNote = new Map<
      string,
      (typeof snap.attachments extends ReadonlyMap<string, infer V> ? V : never)[]
    >();
    for (const a of snap.attachments.values()) {
      const l = byNote.get(a.noteId) ?? [];
      l.push(a);
      byNote.set(a.noteId, l);
    }
    for (const n of snap.notes.values()) {
      if (ctx.protect.has(n.id)) continue;
      const path = paths.get(n.id)!;
      noteByPath.set(path, n);
      // The text is attached only when the file differs from the remote (it is then sent inline).
      if (ctx.remote.files.get(path)?.sha === n.sha) {
        files.push({ path, sha: n.sha, size: n.summary.size });
      } else {
        const text = await noteText(storage, snap, n.id);
        files.push({ path, sha: n.sha, size: utf8Length(text), text });
      }
      if (n.trashed) {
        const local = trashMetaJson({
          fileName: splitNotePath(path).fileName,
          group: n.group,
          trashedAt: n.summary.trashedAt!,
        });
        const mp = trashMetaPath(n.id);
        const rm = ctx.remote.files.get(mp);
        const remoteText = rm ? utf8Decode(await ctx.readRemote(rm.sha)) : null;
        files.push(await textFile(mp, stableTrashMeta(local, remoteText)));
      }
      const atts = (byNote.get(n.id) ?? []).sort((a, b) => (a.name < b.name ? -1 : 1));
      const meta = new Map<string, { type: string; trashedAt: number | null }>();
      const bm = ctx.remote.files.get(blobMetaPath(n.id));
      const remoteMeta = bm
        ? parseBlobMeta(utf8Decode(await ctx.readRemote(bm.sha)) ?? "")
        : new Map<string, { type: string; trashedAt: number | null }>();
      for (const a of atts) {
        const prev = remoteMeta.get(a.name);
        const local = a.trashed ? (a.trashedAt ?? a.modifiedAt) : null;
        // A trash time that differs from the remote's alone is not a change (each device has its own).
        const trashedAt =
          typeof prev?.trashedAt === "number" && local !== null ? prev.trashedAt : local;
        meta.set(a.name, { type: a.type, trashedAt });
        files.push({ path: localAttachmentPath(a), sha: a.sha, size: a.size });
      }
      const metaText = blobMetaJson(meta);
      if (metaText !== null) files.push(await textFile(blobMetaPath(n.id), metaText));
    }
    if (snap.labels && !ctx.protect.has(LABELS_KEY)) {
      files.push({
        path: LABELS_PATH,
        sha: snap.labels.sha,
        size: utf8Length(snap.labels.text),
        text: snap.labels.text,
      });
    }
    for (const [name, f] of snap.skills) {
      if (ctx.protect.has(name)) continue;
      files.push({
        path: skillRepoPath(name),
        sha: f.sha,
        size: utf8Length(f.text),
        text: f.text,
      });
    }
    // The ledger head goes into the same commit as the sync (docs/LEDGER.md 5.2); a failed read leaves it out.
    const ledgerHead = deps.ledgerHead ? await deps.ledgerHead().catch(() => null) : null;
    if (ledgerHead) files.push(await ledgerHeadFile(ledgerHead, hasher));
    if (ctx.firstPush === true && !storage.capabilities.fileNames) {
      files.push(
        await textFile(
          VAULT_JSON_PATH,
          vaultJson({ id: vaultId, fileNaming: ctx.strategy, renameOnTitleChange: true }),
        ),
      );
    }
    if (ctx.firstPush === true && storage.capabilities.fileNames && deps.vaultJsonText) {
      const text = await deps.vaultJsonText();
      if (text !== null) files.push(await textFile(VAULT_JSON_PATH, text));
    }
    return { files, noteByPath };
  }

  // ---- one sync ----

  async function sync(options: SyncOptions = {}): Promise<SyncReport> {
    const startedAt = clock.now();
    const empty = (outcome: SyncReport["outcome"], error?: GitSyncErrorInfo): SyncReport => ({
      vaultId,
      startedAt,
      finishedAt: clock.now(),
      outcome,
      rounds: 0,
      pushed: null,
      head: null,
      pulledCount: 0,
      pushedCount: 0,
      items: [],
      ...(error ? { error } : {}),
    });
    try {
      const name: SyncLockName = `${SYNC_LOCK_PREFIX}${vaultId}`;
      const res = await deps.lock.runExclusive(name, () => run(options, startedAt));
      return res === "locked" ? empty("locked") : res;
    } catch (e) {
      if (e instanceof CancelledError) return empty("cancelled");
      return empty("failed", errorInfo(e));
    }
  }

  async function run(options: SyncOptions, startedAt: number): Promise<SyncReport> {
    const check = (): void => {
      if (options.isCancelled?.() === true) throw new CancelledError();
    };
    await deps.flushSaves();
    check();
    let st = await store.load(vaultId);
    if (st === null) {
      throw new GitSyncError("not-found", "This vault is not connected to a repository");
    }
    const repo = await transport.getRepo();
    if (!repo.canPush) {
      throw new GitSyncError("forbidden", "The token cannot write to the repository");
    }
    st = {
      ...st,
      visibility: repo.visibility,
      publicBarDismissed: st.visibility === repo.visibility ? st.publicBarDismissed : false,
    };
    const readRemote = blobReader();
    const items: SyncReportItem[] = [];
    let pulled = 0;
    let pushedCommit: GitSha | null = null;
    let pushedCount = 0;
    let rounds = 0;
    let head: GitSha | null = null;
    let retry = false;
    // One snapshot per sync, so the result never depends on timing: a lock taken or freed meanwhile never splits the apply of one note.
    const held: ReadonlySet<string> = deps.heldNoteIds ? await deps.heldNoteIds() : new Set();
    let finished = false;
    let didWork = false;
    const baseView = await loadBaseView(st);
    const baseHead = st.base?.commit ?? null;
    const baseIndex = st.base ? await store.loadBaseIndex(vaultId, st.base.commit) : null;
    const known = new Map((baseIndex?.entries ?? []).map((e) => [e.path, e]));
    const prefer = new Map([...baseView.notes.values()].map((n) => [n.id, n.path]));
    const branch = st.repo.branch;

    while (rounds < MAX_SYNC_ROUNDS && !finished) {
      rounds++;
      check();
      head = await transport.getHead(branch);
      if (head === null && st.base !== null) {
        // The branch is gone (renamed, deleted, repo recreated). An empty remote would purge the local trash
        // and push an unrelated root commit, so stop before planning.
        throw new GitSyncError(
          "branch-missing",
          "The branch this vault was synced with no longer exists on the remote",
        );
      }
      let remote: TreeView = emptyView();
      let remoteTree: GitSha | null = null;
      if (head !== null) {
        // (A base that kept old entries for held notes lags the tree: read the tree then.)
        if (head === baseHead && !st.base?.held?.length) {
          remote = baseView;
          remoteTree = st.base!.tree;
        } else {
          const c = await transport.getCommit(head);
          remoteTree = c.tree;
          remote = await fetchView(c.tree, known, prefer, readRemote, check);
        }
      }
      check();
      const vj = remote.files.get(VAULT_JSON_PATH);
      const strategy = strategyOf(vj ? utf8Decode(await readRemote(vj.sha)) : null);
      const fileNames = storage.capabilities.fileNames;
      let snap = await readSnapshot(deps, check);
      const refs = pathRefs(remote, baseView);
      let paths = assignNotePaths(snap, refs, strategy, remote.files.keys(), fileNames);

      // ---- plan and apply the pull ----
      const planItems: SyncReportItem[] = [];
      const protect = new Set<string>();
      const applies = await planPull({
        st,
        snap,
        paths,
        base: baseView,
        remote,
        readRemote,
        items: planItems,
        protect,
        held,
        head,
      });
      check();
      const skipped = new Set<string>();
      const done = await execute(applies, skipped, planItems, readRemote, check, paths, remote);
      pulled += done;
      if (done > 0) didWork = true;
      for (const id of skipped) protect.add(id);
      if (skipped.size > 0) retry = true;
      if (done > 0) {
        snap = await readSnapshot(deps, check);
        paths = assignNotePaths(snap, refs, strategy, remote.files.keys(), fileNames);
      }
      for (const it of planItems) {
        items.push(
          it.newNoteId !== undefined && paths.has(it.newNoteId)
            ? { ...it, otherPath: paths.get(it.newNoteId)! }
            : it,
        );
      }
      check();

      // ---- push ----
      const local = await buildLocalFiles(snap, paths, {
        protect,
        remote,
        readRemote,
        strategy,
        firstPush: st.base === null,
      });
      const keep = new Set<string>(remote.foreign);
      const basePaths = new Set<string>(baseView.files.keys());
      for (const n of snap.notes.values()) {
        const rn = remote.notes.get(n.id);
        if (rn && !protect.has(n.id)) {
          basePaths.add(rn.path);
          if (remote.files.has(trashMetaPath(n.id))) basePaths.add(trashMetaPath(n.id));
        }
      }
      for (const id of protect) {
        if (id === LABELS_KEY) keep.add(LABELS_PATH);
        if (isSkillVaultName(id)) keep.add(skillRepoPath(id));
        for (const p of remote.files.keys()) if (noteIdOfPath(p) === id) keep.add(p);
        const rn = remote.notes.get(id);
        if (rn) keep.add(rn.path);
      }
      if (!storage.capabilities.vaultFiles) {
        // Storage that carries no vault files shows no skills: their absence is never a deletion.
        for (const path of remote.files.keys()) if (skillNameOfPath(path)) keep.add(path);
      }
      const remoteShas = new Map<string, GitSha>([...remote.files].map(([p, f]) => [p, f.sha]));
      const rs = remote.files.get(GIT_SKIPPED_PATH);
      const build = await buildPush({
        parent: head,
        baseTree: remoteTree,
        message: clock.isoNow(),
        local: local.files,
        remote: remoteShas,
        remoteSkippedText: rs ? utf8Decode(await readRemote(rs.sha)) : null,
        basePaths,
        keep,
        firstPush: st.base === null,
        ownSkipped: new Set(st.skippedPaths),
        hasher,
      });
      let newHead = head;
      let newTree = remoteTree;
      let entries: BaseIndexEntry[] | null = null;
      if (build.plan !== null) {
        check();
        // Binary files go up first so the tree request can refer to them by blob id.
        const uploaded = new Map<string, GitSha>();
        for (const u of build.uploads) {
          const noteId = noteIdOfPath(u.path)!;
          const bytes = await storage.getBlob(
            noteId,
            u.path.slice(u.path.indexOf(`${noteId}/`) + noteId.length + 1),
          );
          uploaded.set(u.path, await transport.createBlob(bytes));
        }
        const changes: TreeChange[] = build.plan.changes.map((c) =>
          "sha" in c && uploaded.has(c.path) ? { ...c, sha: uploaded.get(c.path)! } : c,
        );
        let tree = build.plan.baseTree;
        for (const chunk of chunkTreeChanges(changes)) {
          check();
          tree = await transport.createTree({ baseTree: tree, changes: chunk });
        }
        const commit = await transport.createCommit({
          message: build.plan.message,
          tree: tree!,
          parents: head === null ? [] : [head],
        });
        const ref = await transport.updateRef({ branch, sha: commit, expected: head });
        if (!ref.ok) continue; // the branch moved: plan again from the new head
        pushedCommit = commit;
        pushedCount = changes.length;
        didWork = true;
        newHead = commit;
        newTree = tree;
        entries = await indexAfterPush(remote, changes, local);
        for (const s of build.plan.skipped) {
          items.push(sizeItem("large-file-skipped", s.path, s.size));
        }
        for (const w of build.warnings) items.push(sizeItem("large-file-warning", w.path, w.size));
      }
      items.push(...untouchedItems(remote, baseView));
      for (const d of remote.duplicates) {
        if (!baseView.files.has(d.otherPath)) {
          items.push({
            kind: "duplicate-id",
            noteId: d.noteId,
            path: d.path,
            otherPath: d.otherPath,
          });
        }
      }

      // ---- advance the base ----
      let next: SyncState = { ...st, skippedPaths: [...build.ownSkipped].sort() };
      const copies = items.filter(
        (i) => i.kind === "conflict-copy" && i.noteId !== undefined && i.newNoteId !== undefined,
      );
      if (copies.length > 0)
        next = {
          ...next,
          conflicts: {
            ...st.conflicts,
            ...Object.fromEntries(copies.map((i) => [i.newNoteId!, i.noteId!])),
          },
        };
      let advancedBase: SyncBase | null = null;
      // (A base that still lists held notes is rewritten from the full tree even when the head did not move.)
      if (
        !retry &&
        newHead !== null &&
        newTree !== null &&
        (newHead !== baseHead || (st.base?.held?.length ?? 0) > 0)
      ) {
        // Held notes keep their entries from the old base, so only they are planned again (the rest of the vault
        // moves on and later merges use a current base).
        const heldIds = [
          ...new Set(items.filter((i) => i.kind === "apply-held").map((i) => i.noteId!)),
        ];
        let advanced = entries ?? remote.entries;
        if (heldIds.length > 0) {
          const isHeld = (e: BaseIndexEntry): boolean => {
            const id = e.noteId ?? noteIdOfPath(e.path);
            return id !== null && heldIds.includes(id);
          };
          const current = advanced.filter((e) => !isHeld(e));
          const taken = new Set(current.map((e) => e.path));
          // The old entries of held notes; one that shares a path with a current entry (another note took the path
          // after the held note moved away) is dropped, so that note keeps its own base.
          const kept = (baseIndex?.entries ?? baseView.entries).filter(
            (e) => isHeld(e) && !taken.has(e.path),
          );
          advanced = [...current, ...kept].sort((x, y) =>
            x.path < y.path ? -1 : x.path > y.path ? 1 : 0,
          );
        }
        await store.saveBaseIndex(vaultId, { commit: newHead, entries: advanced });
        advancedBase = {
          commit: newHead,
          tree: newTree,
          syncedAt: clock.now(),
          ...(heldIds.length > 0 ? { held: heldIds } : {}),
        };
        next = { ...next, base: advancedBase };
      }
      const conflicted = retry || items.some((i) => CONFLICT_KINDS.has(i.kind));
      next = {
        ...next,
        lastSync: { at: clock.now(), outcome: conflicted ? "conflicts" : "ok", head: newHead },
      };
      // Only the fields a sync owns, on a fresh copy of the state: the page may have changed the others meanwhile.
      const seen = repo.visibility;
      const newPairs = Object.fromEntries(copies.map((i) => [i.newNoteId!, i.noteId!]));
      await store.update(vaultId, (cur) =>
        cur === null
          ? null
          : {
              ...cur,
              visibility: seen,
              publicBarDismissed: cur.visibility === seen ? cur.publicBarDismissed : false,
              skippedPaths: next.skippedPaths,
              ...(copies.length > 0 ? { conflicts: { ...cur.conflicts, ...newPairs } } : {}),
              base: advancedBase ?? cur.base,
              lastSync: next.lastSync,
            },
      );
      st = next;
      head = newHead;
      finished = true;
    }
    return {
      vaultId,
      startedAt,
      finishedAt: clock.now(),
      outcome: !finished ? "remote-moved" : didWork ? "synced" : "up-to-date",
      rounds,
      pushed: pushedCommit,
      head,
      pulledCount: pulled,
      pushedCount,
      items,
    };
  }

  function sizeItem(
    kind: "large-file-skipped" | "large-file-warning",
    path: string,
    size: number,
  ): SyncReportItem {
    const noteId = noteIdOfPath(path);
    return { kind, ...(noteId === null ? {} : { noteId }), path, size };
  }

  function untouchedItems(remote: TreeView, base: TreeView): SyncReportItem[] {
    const out: SyncReportItem[] = [];
    const dup = new Set(remote.duplicates.map((d) => d.otherPath));
    for (const path of [...remote.files.keys()].sort()) {
      if (
        base.files.has(path) ||
        path === GIT_SKIPPED_PATH ||
        isLedgerHeadPath(path) ||
        dup.has(path)
      )
        continue;
      const kind = classifyRepoPath(path);
      if (kind === "other" || kind === "ignored" || (kind === "note" && remote.foreign.has(path))) {
        out.push({ kind: "untouched-remote", path });
      }
    }
    return out;
  }

  async function indexAfterPush(
    remote: TreeView,
    changes: readonly TreeChange[],
    local: LocalBuild,
  ): Promise<BaseIndexEntry[]> {
    const map = new Map(remote.entries.map((e) => [e.path, e]));
    const sizes = new Map(local.files.map((f) => [f.path, f.size]));
    for (const c of changes) {
      if ("delete" in c) {
        map.delete(c.path);
        continue;
      }
      const kind = classifyRepoPath(c.path);
      const note = local.noteByPath.get(c.path);
      map.set(c.path, {
        path: c.path,
        sha: "sha" in c ? c.sha : await hasher.blobSha(utf8Bytes(c.text)),
        mode: "100644",
        size: "text" in c ? utf8Length(c.text) : (sizes.get(c.path) ?? 0),
        noteId:
          kind === "note"
            ? (note?.id ?? null)
            : kind === "trash-note"
              ? noteIdOfPath(c.path)
              : null,
        title: kind === "note" ? (note?.title ?? null) : null,
      });
    }
    return [...map.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  /** Whether `head` continues `base`: one compare request. A failed request rejects (retryable), it is never "no". */
  async function isDescendant(head: GitSha, base: GitSha): Promise<boolean> {
    const rel = await transport.compareCommits(base, head);
    return rel === "ahead" || rel === "identical";
  }

  // ---- planning the pull ----

  async function planPull(p: PlanInput): Promise<LocalApply[]> {
    const { snap, paths, base, remote, readRemote, items, protect } = p;
    const remoteHeadOf = p.head;
    const pushOnly = p.st.mode === "push-only";
    const phase1: LocalApply[] = []; // notes become live and get their text and group
    const phase2: LocalApply[] = []; // attachments and vault files
    const phase3: LocalApply[] = []; // trash and purge
    const text = async (sha: GitSha): Promise<string> => {
      const t = utf8Decode(await readRemote(sha));
      if (t === null) throw new GitSyncError("invalid-response", "A remote note is not UTF-8 text");
      return t;
    };
    const trashGroup = async (id: string): Promise<string> => {
      const f = remote.files.get(trashMetaPath(id));
      if (!f) return "";
      try {
        const g = (JSON.parse(await text(f.sha)) as { group?: unknown }).group;
        return typeof g === "string" ? g : "";
      } catch {
        return "";
      }
    };
    // A remote deletion is applied only when the remote head continues the base; a force-pushed history says
    // nothing about what the user trashed here.
    let descends: boolean | null = null;
    const requireDescendant = async (): Promise<void> => {
      if (p.st.base === null || remoteHeadOf === null) return;
      descends ??= await isDescendant(remoteHeadOf, p.st.base.commit);
      if (!descends) {
        throw new GitSyncError(
          "history-rewritten",
          "The remote branch no longer continues the history this vault last synced with",
        );
      }
    };
    const toSide = (n: NoteInfo | undefined): Side | undefined =>
      n && { path: n.path, sha: n.sha, trashed: n.trashed, group: n.group };

    const create = async (id: string, R: Side, body: string): Promise<void> => {
      phase1.push({
        op: "create",
        noteId: id,
        text: body,
        group: R.trashed ? await trashGroup(id) : R.group,
      });
      if (R.trashed) phase3.push({ op: "trash", noteId: id, expectedRev: "" });
    };

    const toRemote = async (id: string, L: Side, R: Side, body: string): Promise<void> => {
      const rev = L.rev!;
      if (L.trashed && !R.trashed) phase1.push({ op: "restore", noteId: id, expectedRev: rev });
      if (!R.trashed && L.group !== R.group) {
        phase1.push({ op: "move", noteId: id, group: R.group, expectedRev: rev });
      }
      if (R.trashed && !L.trashed) {
        const g = await trashGroup(id);
        if (g !== L.group) phase1.push({ op: "move", noteId: id, group: g, expectedRev: rev });
      }
      if (L.sha !== R.sha) {
        if (L.trashed && R.trashed) phase1.push({ op: "restore", noteId: id, expectedRev: rev });
        phase1.push({ op: "write", noteId: id, text: body, expectedRev: rev, saveRevision: true });
        if (L.trashed && R.trashed) phase3.push({ op: "trash", noteId: id, expectedRev: rev });
      }
      if (R.trashed && !L.trashed) phase3.push({ op: "trash", noteId: id, expectedRev: rev });
    };

    const both = async (id: string, L: Side, R: Side, B: Side | undefined): Promise<void> => {
      const editedL = L.sha !== B?.sha;
      const editedR = R.sha !== B?.sha;
      // Trash state: an edit on one side wins over a trash on the other.
      let finalTrashed: boolean;
      if (L.trashed === R.trashed) finalTrashed = L.trashed;
      else if (B === undefined || B.trashed) finalTrashed = false;
      else finalTrashed = !(L.trashed ? editedR : editedL);
      if (L.trashed !== R.trashed && !finalTrashed && B !== undefined && !B.trashed) {
        items.push({ kind: "edit-kept-over-trash", noteId: id, path: L.trashed ? R.path : L.path });
      }
      // Group.
      let group: string;
      if (finalTrashed) group = await trashGroup(id);
      else if (L.trashed) group = R.group;
      else if (R.trashed) group = L.group;
      else {
        const lMoved = B !== undefined && !B.trashed && L.group !== B.group;
        const rMoved = B !== undefined && !B.trashed && R.group !== B.group;
        if (lMoved && rMoved && L.group !== R.group) {
          group = R.group;
          items.push({ kind: "moved-both", noteId: id, path: R.path, otherPath: L.path });
        } else group = lMoved && !rMoved ? L.group : R.group;
      }
      // Text.
      const localText = await noteText(storage, snap, id);
      const remoteText = await text(R.sha);
      let finalText = localText;
      if (L.sha === R.sha) finalText = localText;
      else if (!editedL) finalText = remoteText;
      else if (!editedR) finalText = localText;
      else {
        const baseText = B === undefined ? null : await text(B.sha);
        const merged =
          baseText === null
            ? null
            : diff3Merge({ base: baseText, local: localText, remote: remoteText });
        const parsed = merged === null ? null : parseNote(merged);
        if (merged !== null && parsed !== null && parsed.id === id && parsed.readOnly === null) {
          finalText = merged;
          items.push({ kind: "merged", noteId: id, path: R.path });
        } else {
          finalText = remoteText;
          // The copy is created before the original is overwritten, so a crash in between loses nothing; a
          // copy a crashed run already made is reused.
          const title = copyTitle(localText, CONFLICT_TITLE_PREFIX);
          let newId = await findCopy(snap, L.group, title, copyBody(localText));
          if (newId === null) {
            newId = deps.newId();
            phase1.push({
              op: "create",
              noteId: newId,
              text: conflictCopyText(localText, newId),
              group: L.group,
            });
          }
          items.push({ kind: "conflict-copy", noteId: id, path: R.path, newNoteId: newId });
        }
      }
      const rev = L.rev!;
      if (L.trashed && !finalTrashed) phase1.push({ op: "restore", noteId: id, expectedRev: rev });
      if (group !== L.group) phase1.push({ op: "move", noteId: id, group, expectedRev: rev });
      if (finalText !== localText) {
        if (L.trashed && finalTrashed) phase1.push({ op: "restore", noteId: id, expectedRev: rev });
        phase1.push({
          op: "write",
          noteId: id,
          text: finalText,
          expectedRev: rev,
          saveRevision: true,
        });
        if (L.trashed && finalTrashed) phase3.push({ op: "trash", noteId: id, expectedRev: rev });
      }
      if (finalTrashed && !L.trashed) phase3.push({ op: "trash", noteId: id, expectedRev: rev });
    };

    const ids = new Set<string>([
      ...base.notes.keys(),
      ...remote.notes.keys(),
      ...snap.notes.keys(),
    ]);
    for (const id of [...ids].sort()) {
      const ln = snap.notes.get(id);
      const L: Side | undefined = ln && {
        path: paths.get(id)!,
        sha: ln.sha,
        trashed: ln.trashed,
        group: ln.group,
        rev: ln.summary.rev,
      };
      const B = toSide(base.notes.get(id));
      const R = toSide(remote.notes.get(id));
      if ((L === undefined && R === undefined) || (L && R && sameSide(L, R))) continue;
      const lc = !sameSide(L, B);
      const rc = !sameSide(R, B);
      // A note another window edits: nothing is planned or pushed for it (no write, no conflict copy, no report
      // item but `apply-held`), so both sides stay as they are until a sync that finds the lock free.
      if (p.held.has(id)) {
        protect.add(id);
        if (rc) items.push({ kind: "apply-held", noteId: id, path: (R ?? L)!.path });
        continue;
      }
      if (!rc) continue;
      if (pushOnly) {
        if (!lc) protect.add(id);
        continue;
      }
      if (!lc) {
        // Local unchanged, remote changed: take the remote.
        if (R === undefined) {
          if (L!.trashed) {
            await requireDescendant();
            phase3.push({ op: "purge", noteId: id, expectedRev: L!.rev! });
            items.push({ kind: "purge-applied", noteId: id, path: L!.path });
          } else items.push({ kind: "purge-skipped-live", noteId: id, path: L!.path });
        } else if (L === undefined) await create(id, R, await text(R.sha));
        else await toRemote(id, L, R, await text(R.sha));
        continue;
      }
      // Both sides changed.
      if (R === undefined) {
        // Purged on the remote: an edit wins; a trash alone is pushed and nothing is purged.
        const onlyTrashed = L!.trashed && L!.sha === B?.sha;
        if (!onlyTrashed) items.push({ kind: "edit-kept-over-purge", noteId: id, path: L!.path });
      } else if (L === undefined) {
        // Purged here, changed on the remote: the note comes back with its id.
        await create(id, R, await text(R.sha));
        items.push({ kind: "edit-kept-over-purge", noteId: id, path: R.path });
      } else await both(id, L, R, B);
    }

    await planAttachments(p, phase2);
    await planLabels(p, phase2, text);
    await planSkills(p, phase2, text);
    return [...phase1, ...phase2, ...phase3];
  }

  /** The body a Conflict copy of `localText` has. */
  function copyBody(localText: string): string {
    const parsed = parseNote(localText);
    return parsed.id !== null && parsed.readOnly === null
      ? splitNoteSource(localText).body
      : localText;
  }

  /** A live note in `group` with this title and body: the copy an earlier, interrupted sync made. */
  async function findCopy(
    snap: LocalSnapshot,
    group: string,
    title: string,
    body: string,
  ): Promise<string | null> {
    for (const n of snap.notes.values()) {
      if (n.trashed || n.group !== group || n.title !== title) continue;
      if (splitNoteSource(await noteText(storage, snap, n.id)).body === body) return n.id;
    }
    return null;
  }

  function labelsCopyBody(text: string): string {
    const fence = "````";
    const end = text.endsWith("\n") ? "" : "\n";
    return fence + "json\n" + text + end + fence + "\n";
  }

  function conflictCopyText(localText: string, newId: string): string {
    const now = clock.isoNow();
    const title = copyTitle(localText, CONFLICT_TITLE_PREFIX);
    try {
      const parsed = parseNote(localText);
      if (parsed.id !== null && parsed.readOnly === null) {
        return updateMetadata(
          localText,
          { id: newId as Ulid, title, updated: now },
          { allowIdChange: true },
        );
      }
    } catch {
      // not editable: a new frontmatter goes around the whole text
    }
    return createNoteText({ id: newId as Ulid, created: now, updated: now, title }, localText);
  }

  async function planAttachments(p: PlanInput, out: LocalApply[]): Promise<void> {
    const { snap, base, remote, items, readRemote } = p;
    if (p.st.mode === "push-only" || !storage.capabilities.blobs) return;
    const types = new Map<string, Map<string, { type: string }>>();
    const typeOf = async (id: string, name: string): Promise<string> => {
      let m = types.get(id);
      if (m === undefined) {
        const f = remote.files.get(blobMetaPath(id));
        m = f ? parseBlobMeta(utf8Decode(await readRemote(f.sha)) ?? "") : new Map();
        types.set(id, m);
      }
      return m.get(name)?.type ?? "";
    };
    interface St {
      sha: string;
      trashed: boolean;
    }
    const same = (a?: St, b?: St): boolean =>
      a === undefined || b === undefined ? a === b : a.sha === b.sha && a.trashed === b.trashed;
    const keys = new Set<string>([
      ...base.attachments.keys(),
      ...remote.attachments.keys(),
      ...snap.attachments.keys(),
    ]);
    for (const key of [...keys].sort()) {
      const lA = snap.attachments.get(key);
      const rA = remote.attachments.get(key);
      const L: St | undefined = lA && { sha: lA.sha, trashed: lA.trashed };
      const B: St | undefined = base.attachments.get(key);
      const R: St | undefined = rA;
      if (rA === undefined || R === undefined || same(L, R) || same(R, B)) continue;
      if (!snap.notes.has(rA.noteId) && !remote.notes.has(rA.noteId)) continue;
      if (p.held.has(rA.noteId)) {
        // A held note plans nothing, attachments included; its base entries stay old so this is planned again.
        if (!items.some((i) => i.kind === "apply-held" && i.noteId === rA.noteId)) {
          items.push({ kind: "apply-held", noteId: rA.noteId, path: rA.path });
        }
        continue;
      }
      const { noteId, name } = rA;
      const type = await typeOf(noteId, name);
      let takeBytes = L?.sha !== R.sha;
      let finalTrashed = R.trashed;
      if (L !== undefined && !same(L, B)) {
        if (R.sha === B?.sha) takeBytes = false;
        else if (L.sha !== R.sha && L.sha !== B?.sha) {
          // Both changed the bytes: the remote stays, the local bytes are kept under a conflict name.
          const dot = name.lastIndexOf(".");
          const stem = dot > 0 ? name.slice(0, dot) : name;
          const ext = dot > 0 ? name.slice(dot) : "";
          const used = (n: string): boolean =>
            snap.attachments.has(attachmentKey(noteId, n)) ||
            remote.attachments.has(attachmentKey(noteId, n)) ||
            out.some((o) => o.op === "copyBlob" && o.noteId === noteId && o.name === n);
          let copyName = `${stem} (conflict ${p.st.deviceLabel})${ext}`;
          for (let k = 2; used(copyName); k++) {
            copyName = `${stem} (conflict ${p.st.deviceLabel} ${String(k)})${ext}`;
          }
          out.push({ op: "copyBlob", noteId, from: name, name: copyName, type: lA!.type });
          items.push({
            kind: "attachment-conflict-copy",
            noteId,
            path: rA.path,
            otherPath: rA.path.slice(0, rA.path.length - name.length) + copyName,
          });
        }
        if (B !== undefined && L.trashed !== B.trashed && R.trashed === B.trashed) {
          finalTrashed = L.trashed;
        }
      }
      if (takeBytes) out.push({ op: "putBlob", noteId, name, sha: R.sha, type });
      if (finalTrashed && (takeBytes || !L?.trashed)) {
        out.push({ op: "trashBlob", noteId, name });
      } else if (!finalTrashed && L?.trashed === true && !takeBytes) {
        out.push({ op: "restoreBlob", noteId, name });
      }
    }
  }

  async function planLabels(
    p: PlanInput,
    out: LocalApply[],
    text: (sha: GitSha) => Promise<string>,
  ): Promise<void> {
    const { snap, base, remote, items } = p;
    if (p.st.mode === "push-only" || !storage.capabilities.vaultFiles) return;
    const r = remote.files.get(LABELS_PATH);
    const b = base.files.get(LABELS_PATH);
    const l = snap.labels;
    if (r === undefined || r.sha === b?.sha || r.sha === l?.sha) return;
    const decoded = utf8Decode(await p.readRemote(r.sha));
    if (decoded === null) {
      // Not text: left as it is, like a foreign file; the local labels are not pushed over it.
      p.protect.add(LABELS_KEY);
      items.push({ kind: "untouched-remote", path: LABELS_PATH });
      return;
    }
    const remoteText = decoded;
    const write = (body: string): void => {
      out.push({
        op: "writeVaultFile",
        name: "labels.json",
        text: body,
        expectedRev: l ? l.rev : null,
      });
    };
    if (l === null || b === undefined || l.sha === b.sha) {
      write(remoteText);
      return;
    }
    const merged = diff3Merge({ base: await text(b.sha), local: l.text, remote: remoteText });
    if (merged === null) {
      // The local labels are kept in a note first, so they survive a crash and a reload (the report is memory
      // only); a note an interrupted run already made is reused.
      const title = `${CONFLICT_TITLE_PREFIX}labels.json`;
      const body = labelsCopyBody(l.text);
      let newId = await findCopy(snap, "", title, body);
      if (newId === null) {
        newId = deps.newId();
        const now = clock.isoNow();
        out.push({
          op: "create",
          noteId: newId,
          text: createNoteText({ id: newId as Ulid, created: now, updated: now, title }, body),
          group: "",
        });
      }
      write(remoteText);
      items.push({ kind: "labels-conflict", path: LABELS_PATH, text: l.text, newNoteId: newId });
    } else {
      write(merged);
      items.push({ kind: "merged", path: LABELS_PATH });
    }
  }

  /** Stem of the conflict copies of a skill file: its id cut so that stem + `-conflict-xxxxxx` fits 40 characters. */
  function skillCopyStem(name: SkillVaultFileName): string {
    return `skills/${name.slice("skills/".length, -".md".length).slice(0, 24)}-conflict-`;
  }

  /**
   * Skill files (`.postapad/skills/<id>.md`), three-way per path (docs/GIT-SYNC.md section 7). A change on one
   * side is taken; text changed on both sides is merged, or on a conflict the remote text stays and the local
   * text is kept in a conflict copy first. A deletion never beats an edit; a remote deletion of an unchanged file
   * moves it to the vault's trash.
   */
  async function planSkills(
    p: PlanInput,
    out: LocalApply[],
    text: (sha: GitSha) => Promise<string>,
  ): Promise<void> {
    const { snap, base, remote, items } = p;
    if (!storage.capabilities.vaultFiles) return;
    const names = new Set<SkillVaultFileName>([...snap.skills.keys(), ...snap.skillsReadOnly]);
    for (const path of [...remote.files.keys(), ...base.files.keys()]) {
      const n = skillNameOfPath(path);
      if (n !== null) names.add(n);
    }
    for (const name of [...names].sort()) {
      const path = skillRepoPath(name);
      const r = remote.files.get(path);
      const b = base.files.get(path);
      const l = snap.skills.get(name);
      if (snap.skillsReadOnly.has(name)) {
        p.protect.add(name);
        continue;
      }
      if (l === undefined && b !== undefined) {
        // Not listed is not deleted: a file storage still has but does not list is never deleted from the repo.
        // Any read error other than not-found (a link, a folder in its place, an unreadable file) means the
        // path exists but storage does not manage it: it is left alone and reported, never a reason to stop.
        let unmanaged = true;
        try {
          await storage.readVaultFile(name);
        } catch (e) {
          if (isStorageError(e, "not-found")) unmanaged = false;
          else if (!isStorageError(e)) throw e;
        }
        if (unmanaged) {
          p.protect.add(name);
          if (r !== undefined) items.push({ kind: "untouched-remote", path });
          continue;
        }
      }
      // A remote file that is not UTF-8 text is left alone for as long as it stays that way: the base moving on
      // must not turn the local copy into a change that overwrites it.
      let decoded: string | null = null;
      if (r !== undefined && r.sha !== l?.sha) {
        decoded = utf8Decode(await p.readRemote(r.sha));
        if (decoded === null) {
          p.protect.add(name);
          // Reported while the remote is new, and while a local copy exists that differs from the base.
          if (r.sha !== b?.sha || snap.skills.get(name)?.sha !== b.sha)
            items.push({ kind: "untouched-remote", path });
          continue;
        }
      }
      if (p.st.mode === "push-only") continue;
      if (r?.sha === b?.sha || (r !== undefined && r.sha === l?.sha)) continue;
      if (r === undefined) {
        // Deleted on the remote (it was in the base).
        if (l === undefined) continue;
        if (l.sha === b?.sha) out.push({ op: "trashVaultFile", name, expectedRev: l.rev });
        else items.push({ kind: "edit-kept-over-purge", path });
        continue;
      }
      if (decoded === null) continue; // not reached: here the remote differs from the local file
      const write = (body: string): void => {
        out.push({ op: "writeVaultFile", name, text: body, expectedRev: l ? l.rev : null });
      };
      if (l === undefined) {
        write(decoded);
        if (b !== undefined) items.push({ kind: "edit-kept-over-trash", path });
        continue;
      }
      if (l.sha === b?.sha) {
        write(decoded);
        continue;
      }
      const merged =
        b === undefined
          ? null
          : diff3Merge({ base: await text(b.sha), local: l.text, remote: decoded });
      if (merged !== null) {
        write(merged);
        items.push({ kind: "merged", path });
        continue;
      }
      // An interrupted run may have made the copy already: it is found by its name stem and identical text.
      const stem = skillCopyStem(name);
      let copy = [...snap.skills].find(([n, f]) => n.startsWith(stem) && f.text === l.text)?.[0];
      if (copy === undefined) {
        copy = `${stem}${deps.newId().slice(-6).toLowerCase()}.md` as SkillVaultFileName;
        out.push({
          op: "writeVaultFile",
          name: copy,
          text: l.text,
          expectedRev: null,
          guard: name,
        });
      }
      write(decoded);
      items.push({ kind: "conflict-copy", path, otherPath: skillRepoPath(copy) });
    }
  }

  // ---- applying the pull ----

  async function execute(
    applies: readonly LocalApply[],
    skipped: Set<string>,
    items: SyncReportItem[],
    readRemote: ReadBlob,
    check: () => void,
    paths: ReadonlyMap<string, string>,
    remote: TreeView,
  ): Promise<number> {
    const revs = new Map<string, string>();
    let done = 0;
    for (const op of applies) {
      check();
      const id =
        "noteId" in op
          ? op.noteId
          : ((op.op === "writeVaultFile" ? op.guard : undefined) ?? op.name);
      if (skipped.has(id)) continue;
      try {
        await applyOne(op, revs, readRemote);
        done++;
        if (op.op === "trashVaultFile")
          items.push({ kind: "trash-applied", path: `${POSTAPAD_DIR}/${op.name}` });
      } catch (e) {
        if (!(isStorageError(e) && RETRYABLE.has(e.code))) throw e;
        skipped.add(id);
        const path =
          "noteId" in op ? (paths.get(id) ?? remote.notes.get(id)?.path) : `${POSTAPAD_DIR}/${id}`;
        items.push({
          kind: "apply-retry",
          ...("noteId" in op ? { noteId: id } : {}),
          ...(path === undefined ? {} : { path }),
        });
      }
    }
    return done;
  }

  async function applyOne(
    op: LocalApply,
    revs: Map<string, string>,
    readRemote: ReadBlob,
  ): Promise<void> {
    const rev = (id: string, given: string): string => revs.get(id) ?? given;
    const typeOpt = (t: string): { type?: string } => (t === "" ? {} : { type: t });
    switch (op.op) {
      case "create":
        revs.set(op.noteId, (await storage.create(op.text, { group: op.group })).rev);
        return;
      case "write":
        if (op.saveRevision && storage.capabilities.revisions) {
          await storage.saveRevision(op.noteId, { reason: "auto" });
        }
        revs.set(
          op.noteId,
          (await storage.write(op.noteId, op.text, { expectedRev: rev(op.noteId, op.expectedRev) }))
            .rev,
        );
        return;
      case "move":
        revs.set(
          op.noteId,
          (await storage.move(op.noteId, op.group, { expectedRev: rev(op.noteId, op.expectedRev) }))
            .rev,
        );
        return;
      case "trash": {
        const exp = rev(op.noteId, op.expectedRev);
        revs.set(
          op.noteId,
          (await storage.trash(op.noteId, exp === "" ? {} : { expectedRev: exp })).rev,
        );
        return;
      }
      case "restore":
        revs.set(
          op.noteId,
          (await storage.restore(op.noteId, { expectedRev: rev(op.noteId, op.expectedRev) })).rev,
        );
        return;
      case "purge":
        await storage.purge(op.noteId, { expectedRev: rev(op.noteId, op.expectedRev) });
        revs.delete(op.noteId);
        return;
      case "putBlob":
        await storage.putBlob(op.noteId, op.name, await readRemote(op.sha), typeOpt(op.type));
        return;
      case "copyBlob":
        await storage.putBlob(
          op.noteId,
          op.name,
          await storage.getBlob(op.noteId, op.from),
          typeOpt(op.type),
        );
        return;
      case "trashBlob":
        await storage.trashBlob(op.noteId, op.name);
        return;
      case "restoreBlob":
        await storage.restoreBlob(op.noteId, op.name);
        return;
      case "writeVaultFile":
        await storage.writeVaultFile(op.name, op.text, { expectedRev: op.expectedRev });
        return;
      case "trashVaultFile":
        await storage.trashVaultFile(op.name, { expectedRev: op.expectedRev });
        return;
    }
  }

  // ---- pending changes ----

  async function pendingChanges(): Promise<PendingStatus> {
    const st = await store.load(vaultId);
    if (st === null) return { pending: 0, lastSyncAt: null, base: null };
    const snap = await readSnapshot(deps, () => undefined);
    const idx = st.base ? await store.loadBaseIndex(vaultId, st.base.commit) : null;
    const base = idx ? await viewOfIndex(idx) : emptyView();
    const paths = assignNotePaths(
      snap,
      pathRefs(base, base),
      "title",
      base.files.keys(),
      storage.capabilities.fileNames,
    );
    const built = await buildLocalFiles(snap, paths, {
      protect: new Set(),
      remote: base,
      readRemote: () => Promise.resolve(new Uint8Array()),
      strategy: "title",
    });
    const diff = diffTrees(
      idx ? idx.entries.map((e) => ({ path: e.path, sha: e.sha, mode: e.mode })) : [],
      built.files
        .filter((f) => f.path !== VAULT_JSON_PATH && f.path !== GITIGNORE_PATH)
        .map((f) => ({ path: f.path, sha: f.sha, mode: "100644" as const })),
    );
    const pending = diff.filter((d) => {
      const kind = classifyRepoPath(d.path);
      if (d.kind === "deleted") return DELETABLE.has(kind) && !base.foreign.has(d.path);
      // Derived files carry device-local times: a changed one alone is not a pending change.
      if (d.kind === "modified" && (kind === "trash-meta" || kind === "blob-meta")) return false;
      // The ledger head moves with every revision: it rides along with a sync but is no change by itself.
      if (isLedgerHeadPath(d.path)) return false;
      return kind !== "gitignore";
    }).length;
    return { pending, lastSyncAt: st.lastSync?.at ?? null, base: st.base?.commit ?? null };
  }

  return { sync, pendingChanges };
}
