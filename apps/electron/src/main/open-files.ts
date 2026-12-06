// Files handed to the app by the OS ("Open with", a second launch): checked, then turned into `OpenedFile`s for
// the page to offer as an import. The original file is only ever read. No absolute path reaches the page.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, isAbsolute, relative, sep } from "node:path";
import type { OpenedFile } from "../shared/desktop-api";
import { isInside } from "./vault/folder-check";

export const MAX_FILES_PER_LAUNCH = 20;
export const MAX_FILE_BYTES = 16 * 1024 * 1024;

/** Command-line arguments that could be files: not the executable, not a switch, at most 20. */
export function candidatePaths(argv: readonly string[]): string[] {
  return argv
    .slice(1)
    .filter((a) => a !== "" && !a.startsWith("-"))
    .slice(0, MAX_FILES_PER_LAUNCH);
}

export interface OpenFilesDeps {
  platform: string;
  /** Root of the open vault, or `null`. */
  currentRoot(): string | null;
  /** The note id of the file at a vault-relative path (slash separated), or `null` when it is not a note. */
  resolveInCurrent(relativePath: string): Promise<string | null>;
}

/** One argument to one result; `null` for arguments that are not a markdown file path at all. */
export async function openedFile(arg: string, deps: OpenFilesDeps): Promise<OpenedFile | null> {
  const name = basename(arg);
  if (!isAbsolute(arg) || !/\.md$/i.test(arg)) return null;
  let real: string;
  let size: number;
  try {
    const st = lstatSync(arg);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    size = st.size;
    real = realpathSync.native(arg);
  } catch {
    return { kind: "unreadable", name, reason: "io" };
  }
  if (size > MAX_FILE_BYTES) return { kind: "unreadable", name, reason: "too-large" };

  const root = deps.currentRoot();
  if (root !== null) {
    let realRoot = root;
    try {
      realRoot = realpathSync.native(root);
    } catch {
      /* compare against the root as given */
    }
    if (isInside(realRoot, real, deps.platform)) {
      const rel = relative(realRoot, real).split(sep).join("/");
      const id = rel.startsWith("..") || rel === "" ? null : await deps.resolveInCurrent(rel);
      if (id !== null) return { kind: "note", noteId: id };
    }
  }
  try {
    const bytes = readFileSync(real);
    if (bytes.byteLength > MAX_FILE_BYTES) return { kind: "unreadable", name, reason: "too-large" };
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { kind: "external", name, text };
  } catch (e) {
    return {
      kind: "unreadable",
      name,
      reason: e instanceof TypeError ? "not-utf8" : "io",
    };
  }
}

export async function openedFiles(
  argv: readonly string[],
  deps: OpenFilesDeps,
): Promise<OpenedFile[]> {
  const out: OpenedFile[] = [];
  for (const a of candidatePaths(argv)) {
    const f = await openedFile(a, deps);
    if (f !== null) out.push(f);
  }
  return out;
}
