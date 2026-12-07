// What a folder the user is about to open as a vault holds, so the app can say so and ask first
// (docs/DESKTOP.md section 9). Reads only; never writes. The walk is bounded by a count, not a timer.
import { lstat, opendir, readFile, readdir } from "node:fs/promises";
import { dirname, join, parse } from "node:path";
import type { VaultEntry } from "./store";

/** Files the OS drops into folders by itself: they do not make a folder "not empty". */
const OS_JUNK = new Set(["desktop.ini", "thumbs.db", ".ds_store", ".localized"]);

/** Top-level names that mean the folder belongs to a program or a code project. */
const PROJECT_MARKERS = [
  ".git",
  ".hg",
  ".svn",
  "package.json",
  "node_modules",
  "Cargo.toml",
  "pyproject.toml",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "Makefile",
  "CMakeLists.txt",
  ".vscode",
  ".idea",
] as const;

/** Top-level names of other note apps that keep Markdown files: worth saying, not a reason to stop. */
const OTHER_APPS: readonly (readonly [string, string])[] = [
  [".obsidian", "Obsidian"],
  ["logseq", "Logseq"],
  [".foam", "Foam"],
];

/** How many directory entries the content walk looks at before it stops counting. */
export const WALK_LIMIT = 20_000;

export type VaultMarker =
  /** No `.postapad` entry. */
  | "none"
  /** `.postapad` is a folder without a readable `vault.json` (left from an earlier open, or damaged). */
  | "partial"
  /** `.postapad/vault.json` exists but is not valid JSON or has no valid id. */
  | "invalid"
  /** A vault of this version. */
  | "ok"
  /** A vault made by a newer version: it opens read-only. */
  | "newer";

export interface FolderState {
  /**
   * missing: nothing at the path (the default folder is created).
   * empty: nothing in it but OS files or an incomplete `.postapad` (case 0).
   * foreign: not empty, never a Postapad vault (cases 1-2).
   * vault-new: a Postapad vault this computer has not opened at this path (case 3).
   * vault-known: a vault this computer has opened here before (case 4).
   * blocked: cannot be used at all (see `blocked`).
   */
  kind: "missing" | "empty" | "foreign" | "vault-new" | "vault-known" | "blocked";
  blocked?: "not-folder" | "unreadable" | "marker-not-folder";
  marker: VaultMarker;
  /** Vault id from `vault.json`, when valid. */
  vaultId: string | null;
  /** Top-level entries, not counting OS files and `.postapad`. */
  items: number;
  /** Markdown files found below the folder (dot folders skipped, as the vault scan does). */
  markdown: number;
  /** Other files found the same way. */
  otherFiles: number;
  /** True when the walk stopped at `WALK_LIMIT`: the counts are lower bounds. */
  capped: boolean;
  /** Which of `PROJECT_MARKERS` are at the top level. */
  projectMarkers: string[];
  /** Other note apps that use this folder too (both apps edit the same files). */
  otherApps: string[];
  /** Folders below that are vaults themselves (their notes would show up twice). */
  nestedVaults: number;
  /** A folder above is a vault (this folder's notes already belong to it). */
  insideVault: boolean;
  /** The recent-list entry for this path, if any. */
  knownHere: VaultEntry | null;
  /** The same vault id was opened at another path that still holds it (a copy, or the folder it was moved from). */
  knownElsewhere: VaultEntry | null;
  /** This path is in the recent list, but the vault there now has another id (or none). */
  replacedHere: boolean;
}

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/i;

async function readMarker(
  folder: string,
): Promise<{ marker: VaultMarker; id: string | null } | "not-folder"> {
  const pdir = join(folder, ".postapad");
  let st;
  try {
    st = await lstat(pdir);
  } catch {
    return { marker: "none", id: null };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return "not-folder";
  let text: string;
  try {
    text = await readFile(join(pdir, "vault.json"), "utf8");
  } catch {
    return { marker: "partial", id: null };
  }
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return { marker: "invalid", id: null };
  }
  if (typeof v !== "object" || v === null) return { marker: "invalid", id: null };
  const o = v as Record<string, unknown>;
  const id = typeof o.id === "string" && ULID.test(o.id) ? o.id.toUpperCase() : null;
  if (id === null) return { marker: "invalid", id: null };
  const version = typeof o.postapadVault === "number" ? o.postapadVault : 1;
  return { marker: version > 1 ? "newer" : "ok", id };
}

async function hasVaultJson(folder: string): Promise<boolean> {
  try {
    return (await lstat(join(folder, ".postapad", "vault.json"))).isFile();
  } catch {
    return false;
  }
}

/** True when a folder above `folder` (up to the drive root) holds a vault. */
async function insideAnotherVault(folder: string): Promise<boolean> {
  let cur = dirname(folder);
  const root = parse(folder).root;
  for (let i = 0; i < 64 && cur !== folder; i++) {
    if (await hasVaultJson(cur)) return true;
    if (cur === root) break;
    const up = dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return false;
}

const samePath = (a: string, b: string, caseInsensitive: boolean): boolean =>
  caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;

/** Classifies `folder` (an absolute path that already passed the forbidden-folder check). */
export async function readFolderState(
  folder: string,
  known: readonly VaultEntry[],
  caseInsensitive: boolean,
): Promise<FolderState> {
  const knownHere = known.find((e) => samePath(e.path, folder, caseInsensitive)) ?? null;
  const base: FolderState = {
    kind: "missing",
    marker: "none",
    vaultId: null,
    items: 0,
    markdown: 0,
    otherFiles: 0,
    capped: false,
    projectMarkers: [],
    otherApps: [],
    nestedVaults: 0,
    insideVault: await insideAnotherVault(folder),
    knownHere,
    knownElsewhere: null,
    replacedHere: false,
  };
  let st;
  try {
    st = await lstat(folder);
  } catch (e) {
    // Only "not there" is missing; a folder that exists but cannot be looked at is not offered for creation.
    return (e as NodeJS.ErrnoException).code === "ENOENT"
      ? base
      : { ...base, kind: "blocked", blocked: "unreadable" };
  }
  if (!st.isDirectory() && !st.isSymbolicLink())
    return { ...base, kind: "blocked", blocked: "not-folder" };
  let top: string[];
  try {
    top = await readdir(folder);
  } catch {
    return { ...base, kind: "blocked", blocked: "unreadable" };
  }
  const m = await readMarker(folder);
  if (m === "not-folder") return { ...base, kind: "blocked", blocked: "marker-not-folder" };
  const s: FolderState = { ...base, marker: m.marker, vaultId: m.id };
  const lowerTop = new Set(top.map((n) => n.toLowerCase()));
  s.items = top.filter((n) => n !== ".postapad" && !OS_JUNK.has(n.toLowerCase())).length;
  s.projectMarkers = PROJECT_MARKERS.filter((n) => lowerTop.has(n.toLowerCase()));
  s.otherApps = OTHER_APPS.filter(([n]) => lowerTop.has(n)).map(([, app]) => app);
  await walk(folder, s);

  if (s.vaultId !== null) {
    // Only entries whose folder still holds this vault: a folder it was moved away from no longer counts.
    for (const e of known) {
      if (e.vaultId !== s.vaultId || samePath(e.path, folder, caseInsensitive)) continue;
      const there = await readMarker(e.path);
      if (there !== "not-folder" && there.id === s.vaultId) {
        s.knownElsewhere = e;
        break;
      }
    }
  }
  const isVault = m.marker === "ok" || m.marker === "newer" || m.marker === "invalid";
  // An entry without a recorded id predates id tracking: trust the path. A damaged vault.json has no id to
  // compare, so it is not called a different vault (the damage is reported on its own).
  s.replacedHere =
    knownHere !== null &&
    (!isVault ||
      (m.marker !== "invalid" &&
        knownHere.vaultId !== undefined &&
        knownHere.vaultId !== s.vaultId));
  if (isVault) s.kind = knownHere !== null && !s.replacedHere ? "vault-known" : "vault-new";
  else s.kind = s.items === 0 ? "empty" : "foreign";
  return s;
}

/** Counts files breadth-first, skipping dot folders and links like the vault scan; stops at `WALK_LIMIT`. */
async function walk(root: string, s: FolderState): Promise<void> {
  const queue: string[] = [root];
  let seen = 0;
  while (queue.length > 0) {
    const dir = queue.shift() as string;
    if (dir !== root && (await hasVaultJson(dir))) s.nestedVaults++;
    let handle;
    try {
      handle = await opendir(dir);
    } catch {
      continue;
    }
    for await (const d of handle) {
      if (++seen > WALK_LIMIT) {
        s.capped = true;
        return; // leaving the loop early closes the handle
      }
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) {
        if (!d.name.startsWith(".")) queue.push(join(dir, d.name));
      } else if (d.isFile()) {
        if (OS_JUNK.has(d.name.toLowerCase())) continue;
        if (d.name.toLowerCase().endsWith(".md")) s.markdown++;
        else s.otherFiles++;
      }
    }
  }
}

/**
 * True when start-up may reopen the folder without asking: the same vault this computer opened here last time.
 * A copy elsewhere does not matter here; it is mentioned when a folder is chosen.
 */
export function isPlainKnownVault(s: FolderState): boolean {
  return (
    s.kind === "vault-known" &&
    s.marker === "ok" &&
    !s.replacedHere &&
    s.nestedVaults === 0 &&
    !s.insideVault
  );
}
