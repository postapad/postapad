// Remove a linked git worktree safely on Windows, where its node_modules entries are usually directory junctions
// into the main checkout. `git worktree remove --force` (and recursive deletes such as PowerShell 5.1
// `Remove-Item -Recurse`) can follow a junction and delete the main tree's files. This script first removes every
// symbolic link / junction inside the worktree (the link only, never its target), checks that none is left, and only
// then runs `git worktree remove`.
//
//   node scripts/worktree-remove.mjs <worktree path> [--force] [--dry-run]
//
// --force is passed to `git worktree remove` (needed when the worktree has untracked or modified files such as
// test-results/ or dist/); it is safe here because no link is left to follow. --dry-run lists the links and stops.
// The branch is kept; delete it yourself with `git branch -d <branch>` when it is merged.
import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const force = args.includes("--force");
const dryRun = args.includes("--dry-run");
const target = args.find((a) => !a.startsWith("--"));
if (!target) {
  console.error("usage: node scripts/worktree-remove.mjs <worktree path> [--force] [--dry-run]");
  process.exit(2);
}

const norm = (p) => {
  const r = resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? r.replace(/\//g, "\\").toLowerCase() : r;
};
const git = (...a) => spawnSync("git", a, { encoding: "utf8" });

// The worktree must be a linked worktree of this repository, never the main one.
const list = git("worktree", "list", "--porcelain");
if (list.status !== 0) {
  console.error(list.stderr.trim() || "git worktree list failed");
  process.exit(1);
}
const trees = list.stdout
  .split(/\r?\n/)
  .filter((l) => l.startsWith("worktree "))
  .map((l) => l.slice("worktree ".length));
const wanted = norm(target);
const index = trees.findIndex((t) => norm(t) === wanted);
if (index < 0) {
  console.error(`not a worktree of this repository: ${target}`);
  process.exit(1);
}
if (index === 0) {
  console.error(`refusing to remove the main worktree: ${trees[0]}`);
  process.exit(1);
}
const root = resolve(target);

/** Every symbolic link or junction under `dir`, without ever entering one. */
function findLinks(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    if (st.isSymbolicLink())
      out.push(p); // junctions report as symbolic links
    else if (st.isDirectory() && e.name !== ".git") findLinks(p, out);
  }
  return out;
}

/** Remove the link itself; the directory it points at is never touched. */
function removeLink(p) {
  try {
    unlinkSync(p);
  } catch {
    rmdirSync(p); // a directory junction / symlink on Windows: removes the reparse point only
  }
}

const links = findLinks(root, []);
console.log(`${links.length} link(s) in ${root}`);
if (dryRun) {
  for (const l of links) console.log(`  ${l}`);
  process.exit(0);
}
for (const l of links) removeLink(l);
const left = findLinks(root, []);
if (left.length > 0) {
  console.error(`${left.length} link(s) could not be removed; not removing the worktree:`);
  for (const l of left) console.error(`  ${l}`);
  process.exit(1);
}

const rm = git("worktree", "remove", ...(force ? ["--force"] : []), root);
if (rm.status !== 0) {
  console.error(rm.stderr.trim());
  console.error("links are gone; rerun with --force if the remaining files may be discarded");
  process.exit(1);
}
console.log(`removed worktree ${root}`);
