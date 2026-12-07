// The operation allowlist of `github.request(op, args)`: exactly the `RepoTransport` methods, each with an explicit
// argument check (shape, sizes, the pinned branch). The renderer can name an operation and pass its arguments; it
// can never pass a URL, a header, a token or another repository (docs/DESKTOP.md section 13).
import type { DesktopGitConnectRequest } from "@postapad/core";
import { isBranchName, isRepoName, isRepoOwner } from "@postapad/git-sync";
import type { RepoTarget, RepoTransport } from "@postapad/git-sync";

export type GithubOp = keyof RepoTransport;

/** Largest blob or inline text main forwards (GitHub refuses files over 100 MiB). */
export const MAX_BLOB_BYTES = 100 * 1024 * 1024;
/** Largest total inline text of one tree request. */
export const MAX_TREE_TEXT_BYTES = 100 * 1024 * 1024;
export const MAX_TREE_CHANGES = 10_000;
export const MAX_COMMIT_MESSAGE = 64 * 1024;
export const MAX_PATH = 4096;
export const MAX_CURSOR = 512;

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const MODES = new Set(["100644", "100755", "120000", "160000", "040000"]);

const isSha = (v: unknown): v is string => typeof v === "string" && SHA.test(v);

function hasExactKeys(v: unknown, keys: readonly string[]): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v) as unknown;
  if (proto !== Object.prototype && proto !== null) return false;
  const own = Object.keys(v);
  return own.length === keys.length && keys.every((k) => own.includes(k));
}

/** A repo-relative path: `/`-separated, no empty, `.`, `..` or `.git` segment, no control characters. */
export function isRepoPath(v: unknown): v is string {
  if (typeof v !== "string" || v.length === 0 || v.length > MAX_PATH) return false;
  // eslint-disable-next-line no-control-regex -- control characters never belong in a repository path
  if (/[\u0000-\u001f\u007f\\]/.test(v)) return false;
  return v
    .split("/")
    .every((s) => s !== "" && s !== "." && s !== ".." && s.toLowerCase() !== ".git");
}

const utf8Bytes = (s: string): number => Buffer.byteLength(s, "utf8");

function checkChanges(v: unknown): boolean {
  if (!Array.isArray(v) || v.length > MAX_TREE_CHANGES) return false;
  let text = 0;
  for (const c of v) {
    if (hasExactKeys(c, ["path", "mode", "text"])) {
      if (!isRepoPath(c.path) || c.mode !== "100644" || typeof c.text !== "string") return false;
      text += utf8Bytes(c.text);
      if (text > MAX_TREE_TEXT_BYTES) return false;
    } else if (hasExactKeys(c, ["path", "mode", "sha"])) {
      if (!isRepoPath(c.path) || typeof c.mode !== "string" || !MODES.has(c.mode) || !isSha(c.sha))
        return false;
    } else if (hasExactKeys(c, ["path", "delete"])) {
      if (!isRepoPath(c.path) || c.delete !== true) return false;
    } else {
      return false;
    }
  }
  return true;
}

/** Most blob ids one `getBlobs` call may name (the engine sends 1000 at a time). */
const MAX_BLOB_BATCH = 1000;

type Check = (args: readonly unknown[], target: RepoTarget) => boolean;

const branchIs = (v: unknown, target: RepoTarget): boolean => v === target.branch;

/** Every allowed operation and its argument check. */
export const OP_CHECKS: Readonly<Record<GithubOp, Check>> = {
  getRepo: (a) => a.length === 0,
  getHead: (a, t) => a.length === 1 && branchIs(a[0], t),
  getCommit: (a) => a.length === 1 && isSha(a[0]),
  compareCommits: (a) => a.length === 2 && isSha(a[0]) && isSha(a[1]),
  getTree: (a) => a.length === 1 && isSha(a[0]),
  getBlob: (a) => a.length === 1 && isSha(a[0]),
  getBlobs: (a) =>
    a.length === 1 && Array.isArray(a[0]) && a[0].length <= MAX_BLOB_BATCH && a[0].every(isSha),
  createBlob: (a) =>
    a.length === 1 && a[0] instanceof Uint8Array && a[0].byteLength <= MAX_BLOB_BYTES,
  createTree: (a) =>
    a.length === 1 &&
    hasExactKeys(a[0], ["baseTree", "changes"]) &&
    (a[0].baseTree === null || isSha(a[0].baseTree)) &&
    checkChanges(a[0].changes),
  createCommit: (a) =>
    a.length === 1 &&
    hasExactKeys(a[0], ["message", "tree", "parents"]) &&
    typeof a[0].message === "string" &&
    a[0].message.length <= MAX_COMMIT_MESSAGE &&
    isSha(a[0].tree) &&
    Array.isArray(a[0].parents) &&
    a[0].parents.length <= 2 &&
    a[0].parents.every(isSha),
  updateRef: (a, t) =>
    a.length === 1 &&
    hasExactKeys(a[0], ["branch", "sha", "expected"]) &&
    branchIs(a[0].branch, t) &&
    isSha(a[0].sha) &&
    (a[0].expected === null || isSha(a[0].expected)),
  listPathHistory: (a, t) =>
    (a.length === 2 || a.length === 3) &&
    (branchIs(a[0], t) || isSha(a[0])) &&
    isRepoPath(a[1]) &&
    (a[2] === undefined ||
      a[2] === null ||
      (typeof a[2] === "string" && a[2].length > 0 && a[2].length <= MAX_CURSOR)),
};

export const GITHUB_OPS = Object.keys(OP_CHECKS) as GithubOp[];

export const isGithubOp = (v: unknown): v is GithubOp =>
  typeof v === "string" && Object.prototype.hasOwnProperty.call(OP_CHECKS, v);

/** `null` when the call is allowed, else the refused rule's name. */
export function checkOp(op: unknown, args: unknown, target: RepoTarget): string | null {
  if (!isGithubOp(op)) return "op";
  if (!Array.isArray(args)) return "args";
  return OP_CHECKS[op](args, target) ? null : `args:${op}`;
}

/** `github.connect`'s one argument: exactly these keys and types (the token's shape is checked by the provider). */
export function validateConnectRequest(v: unknown): DesktopGitConnectRequest | null {
  if (!hasExactKeys(v, ["owner", "name", "branch", "token", "remember"])) return null;
  if (!isRepoOwner(v.owner) || !isRepoName(v.name)) return null;
  if (!(v.branch === null || isBranchName(v.branch))) return null;
  if (typeof v.token !== "string" || v.token.length === 0 || v.token.length > 512) return null;
  if (typeof v.remember !== "boolean") return null;
  return { owner: v.owner, name: v.name, branch: v.branch, token: v.token, remember: v.remember };
}

/** `github.request`'s one argument: `{op, args}` with a known op name and an array (checked again per op). */
export function validateRequestCall(v: unknown): { op: GithubOp; args: unknown[] } | null {
  if (!hasExactKeys(v, ["op", "args"]) || !isGithubOp(v.op) || !Array.isArray(v.args)) return null;
  return { op: v.op, args: v.args as unknown[] };
}
