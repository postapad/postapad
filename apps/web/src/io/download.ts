import { AGE_SAVE_SHELL_API, type SaveKind } from "@postapad/core";
import { getPlatform } from "../platform";

// Saves bytes through a Blob and an anchor (the browser build). No network request is made (blob: URL, same document).
export function downloadBytes(name: string, bytes: Uint8Array, type: string): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

const SAVE_KINDS: Record<string, SaveKind> = {
  md: "md",
  zip: "zip",
  json: "json",
  pdf: "pdf",
  tex: "tex",
  age: "age",
};

/**
 * Saves an exported file: through the desktop shell's save dialog when the app runs in it (the same file name as
 * the browser download), else as a browser download. Resolves false when the dialog was cancelled.
 */
export async function saveBytes(name: string, bytes: Uint8Array, type: string): Promise<boolean> {
  const desktop = getPlatform().desktop;
  const kind = SAVE_KINDS[name.slice(name.lastIndexOf(".") + 1).toLowerCase()];
  // `tex` joined the shell's save dialog in shell API 5 and `age` in 9; an older shell would refuse them, so they
  // download instead.
  if (
    desktop &&
    kind &&
    (kind !== "tex" || desktop.shellApi >= 5) &&
    (kind !== "age" || desktop.shellApi >= AGE_SAVE_SHELL_API)
  ) {
    return (await desktop.saveFile({ suggestedName: name, bytes, kind })) === "saved";
  }
  downloadBytes(name, bytes, type);
  return true;
}
