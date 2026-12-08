// Ledger anchors in git (docs/LEDGER.md section 5.2). With the history ledger on, every sync commit carries
// `.postapad/ledger/<ledgerId>.head`: one line `<seq> <entryHash>`. The repository then holds dated copies of the
// head, and a verifier reads them back from the history as anchors. Pure over `RepoTransport`; no DOM, no storage.

import { receiptLine, type LedgerHead } from "@postapad/core";
import type { GitHasher } from "./engine";
import { compareCodeUnits, utf8Bytes, utf8Decode } from "./bytes";
import type { LocalFile } from "./push";
import type { GitSha, RepoTransport } from "./transport";

const LEDGER_DIR = ".postapad/ledger/";
const HEAD_PATH = /^\.postapad\/ledger\/([0-7][0-9A-HJKMNP-TV-Z]{25})\.head$/;
const HEAD_TEXT = /^(0|[1-9][0-9]{0,15}) ([0-9a-f]{64})\n$/;

/** The head of this device's ledger, as the engine commits it. */
export interface LedgerHeadInfo {
  readonly ledgerId: string;
  readonly head: LedgerHead;
}

/** `.postapad/ledger/<ledgerId>.head`. */
export const ledgerHeadPath = (ledgerId: string): string => `${LEDGER_DIR}${ledgerId}.head`;

/** True for a head file path (of any ledger). */
export const isLedgerHeadPath = (path: string): boolean => HEAD_PATH.test(path);

/** The text of a head file: `<seq> <entryHash>` and LF. */
export const ledgerHeadText = (head: LedgerHead): string =>
  `${String(head.seq)} ${head.entryHash}\n`;

/** The ledger id and head of a head file, or `null` when the path or the text is not exactly the form of 5.2. */
export function parseLedgerHeadFile(path: string, text: string): LedgerHeadInfo | null {
  const p = HEAD_PATH.exec(path);
  const t = HEAD_TEXT.exec(text);
  if (!p || !t) return null;
  const seq = Number(t[1]);
  if (!Number.isSafeInteger(seq)) return null;
  return { ledgerId: p[1]!, head: { seq, entryHash: t[2]! } };
}

/** The head file as a file of the push. */
export async function ledgerHeadFile(info: LedgerHeadInfo, hasher: GitHasher): Promise<LocalFile> {
  const text = ledgerHeadText(info.head);
  const bytes = utf8Bytes(text);
  return {
    path: ledgerHeadPath(info.ledgerId),
    sha: await hasher.blobSha(bytes),
    size: bytes.length,
    text,
  };
}

/** Options of `readGitLedgerAnchors`. */
export interface ReadAnchorsOptions {
  /** Only these ledgers (default: every ledger that has a head file). */
  readonly ledgerIds?: readonly string[];
  /** Commits read per ledger, newest first (default 50). Older anchors are not read. */
  readonly maxCommits?: number;
  /** Checked between requests. */
  readonly isCancelled?: () => boolean;
}

/**
 * Anchors from the repository: for every head file on the branch, the heads it had in the newest `maxCommits`
 * commits that changed it, as receipt lines (docs/LEDGER.md 5.1) ready for `verifyLedger` / `verifyVault`. The
 * receipt time is the commit's date. Ordered by ledger id, then oldest first; the same head is listed once.
 * An unreadable or malformed head file is skipped. Rejects like any transport call; callers that treat git as
 * optional catch it and verify without anchors.
 */
export async function readGitLedgerAnchors(
  transport: RepoTransport,
  branch: string,
  options: ReadAnchorsOptions = {},
): Promise<string[]> {
  const max = options.maxCommits ?? 50;
  const cancelled = (): boolean => options.isCancelled?.() === true;
  const tip = await transport.getHead(branch);
  if (tip === null) return [];
  const trees = new Map<GitSha, Promise<ReadonlyMap<string, GitSha>>>();
  const blobsOf = (tree: GitSha): Promise<ReadonlyMap<string, GitSha>> => {
    let p = trees.get(tree);
    if (p === undefined) {
      p = transport
        .getTree(tree)
        .then(
          (t) => new Map(t.entries.filter((e) => e.type === "blob").map((e) => [e.path, e.sha])),
        );
      trees.set(tree, p);
    }
    return p;
  };
  const current = await blobsOf((await transport.getCommit(tip)).tree);
  const wanted = options.ledgerIds ? new Set(options.ledgerIds) : null;
  const paths = [...current.keys()]
    .filter((p) => {
      const m = HEAD_PATH.exec(p);
      return m !== null && (wanted === null || wanted.has(m[1]!));
    })
    .sort(compareCodeUnits);

  const out: string[] = [];
  const blobs = new Map<GitSha, Promise<string | null>>();
  const textOf = (sha: GitSha): Promise<string | null> => {
    let p = blobs.get(sha);
    if (p === undefined) {
      p = transport.getBlob(sha).then(utf8Decode);
      blobs.set(sha, p);
    }
    return p;
  };
  for (const path of paths) {
    const found: string[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    let read = 0;
    while (read < max) {
      if (cancelled()) break;
      const page = await transport.listPathHistory(branch, path, cursor);
      for (const c of page.commits) {
        if (read >= max) break;
        read++;
        const sha = (await blobsOf(c.tree)).get(path);
        const text = sha === undefined ? null : await textOf(sha);
        const info = text === null ? null : parseLedgerHeadFile(path, text);
        if (!info) continue;
        const key = `${String(info.head.seq)} ${info.head.entryHash}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const at = Date.parse(c.authorDate);
        found.push(receiptLine(info.ledgerId, info.head, Number.isFinite(at) ? at : 0));
      }
      cursor = page.next;
      if (cursor === null) break;
    }
    out.push(...found.reverse());
  }
  return out;
}
