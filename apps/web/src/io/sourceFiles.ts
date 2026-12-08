// Turns what the user picked (a folder, a .zip or .enex files) into the file list a converter reads.
// Archives are unpacked here, nested `.zip` entries one level deep into the folder of the same name.
import { MAX_ENEX_BYTES, type InteropApp, type SourceFile } from "@postapad/core";
import { MAX_ARCHIVE_BYTES, ZipReadError, readZipArchive } from "./zipRead";

/** What the user is asked to pick for each import. */
export type PickKind = "folder" | "zip" | "enex" | "md";

export interface ImportChoice {
  readonly app: InteropApp;
  readonly pick: PickKind;
}

/** Import menu entries in menu order. */
export const IMPORT_CHOICES: readonly ImportChoice[] = [
  { app: "obsidian", pick: "folder" },
  { app: "obsidian", pick: "zip" },
  { app: "notion", pick: "zip" },
  { app: "enex", pick: "enex" },
  { app: "keep", pick: "zip" },
  { app: "markdown", pick: "folder" },
  { app: "markdown", pick: "zip" },
  { app: "flagmark", pick: "md" },
];

/** `accept` value of the file picker for a kind. */
export const acceptFor = (pick: PickKind): string =>
  pick === "zip"
    ? ".zip,application/zip"
    : pick === "enex"
      ? ".enex"
      : pick === "md"
        ? ".md,.markdown,.txt,text/markdown,text/plain"
        : "";

const isNoise = (path: string): boolean =>
  path.startsWith("__MACOSX/") ||
  path.split("/").includes("__MACOSX") ||
  /(^|\/)\.DS_Store$/u.test(path);

async function unpack(
  bytes: Uint8Array,
  lastModified: number | undefined,
  budget: { left: number },
  nested: boolean,
): Promise<SourceFile[]> {
  const out: SourceFile[] = [];
  for (const e of await readZipArchive(bytes, budget)) {
    if (isNoise(e.name)) continue;
    const name = e.name.replace(/^\/+/u, "");
    if (name === "") continue;
    if (!nested && /\.zip$/iu.test(name)) {
      try {
        const inner = await unpack(e.data, lastModified, budget, true);
        const folder = name.slice(0, -4);
        for (const f of inner)
          out.push({ path: `${folder}/${f.path}`, bytes: f.bytes, lastModified });
        continue;
      } catch {
        // Not an archive after all: keep the file as it is.
      }
    }
    out.push({
      path: name,
      bytes: e.data,
      ...(lastModified !== undefined ? { lastModified } : {}),
    });
  }
  return out;
}

/**
 * Reads picked files. A folder pick gives paths relative to the picked folder (its own name is dropped);
 * a `.zip` is unpacked; `.enex` and Markdown files are passed as they are. Throws `ZipReadError` for a bad archive.
 */
export async function readSourceFiles(
  files: readonly File[],
  pick: PickKind,
): Promise<SourceFile[]> {
  const out: SourceFile[] = [];
  const budget = { left: MAX_ARCHIVE_BYTES };
  for (const f of files) {
    // The size is known before the bytes are read: a pick that is too large never gets read into memory.
    if (pick === "zip") {
      if (f.size > MAX_ARCHIVE_BYTES) throw new ZipReadError("too-large");
      out.push(
        ...(await unpack(new Uint8Array(await f.arrayBuffer()), f.lastModified, budget, false)),
      );
      continue;
    }
    let path = f.name;
    if (pick === "folder") {
      const rel = f.webkitRelativePath;
      const parts = rel.split("/");
      path = parts.length > 1 ? parts.slice(1).join("/") : f.name;
    }
    if (isNoise(path)) continue;
    if (pick === "enex" && f.size > MAX_ENEX_BYTES) throw new ZipReadError("too-large");
    budget.left -= f.size;
    if (budget.left < 0) throw new ZipReadError("too-large");
    out.push({ path, bytes: new Uint8Array(await f.arrayBuffer()), lastModified: f.lastModified });
  }
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}
