// Durable JSON file writes for main: write a temp file, fsync it, then rename it over the target, all asynchronously
// (a large file never stalls the windows). A crash or power loss leaves the old file or the new one, never a partial
// one. Callers serialize their writes to one file (one writer).
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";

export async function writeJsonDurable(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  const data = JSON.stringify(value);
  const h = await open(tmp, "w");
  try {
    await h.writeFile(data, "utf8");
    await h.sync();
  } finally {
    await h.close();
  }
  await rename(tmp, file);
}

/** The parsed JSON of a file, `null` when it is missing or corrupt. */
export async function readJsonFile(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as unknown;
  } catch {
    return null;
  }
}

export const removeFiles = (...files: string[]): Promise<void[]> =>
  Promise.all(files.map((f) => rm(f, { force: true })));
