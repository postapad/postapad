// What an attachment is, judged from its file name only (never from bytes or from a type a page claims). DOM-free.
//
// Safety rule: a file is opened in the browser's own viewer only when its extension is on the short lists below,
// and the blob handed to the viewer always carries the type this module picks, never the stored one. SVG and HTML
// can run script, so they are never opened: they can only be saved.

import { TEXT_MAX_BYTES } from "../editor/embed/embed-policy";

export type AttachmentKind =
  "image" | "pdf" | "svg" | "html" | "audio" | "video" | "archive" | "office" | "text" | "other";

/** Raster images the browser shows without running anything. */
const IMAGE_TYPES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jpe: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
};

const GROUPS: ReadonlyArray<readonly [AttachmentKind, readonly string[]]> = [
  ["svg", ["svg", "svgz"]],
  ["html", ["html", "htm", "xhtml", "xht", "shtml", "mht", "mhtml"]],
  ["audio", ["mp3", "wav", "ogg", "oga", "flac", "m4a", "aac", "opus"]],
  ["video", ["mp4", "m4v", "mov", "webm", "mkv", "avi", "ogv"]],
  ["archive", ["zip", "7z", "rar", "tar", "gz", "tgz", "bz2", "xz"]],
  [
    "office",
    ["doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp", "hwp", "hwpx", "rtf"],
  ],
  [
    "text",
    ["txt", "md", "markdown", "csv", "tsv", "json", "log", "yaml", "yml", "xml", "toml", "ini"],
  ],
];

/** Lower-case extension without the dot ("" when there is none). */
export function extensionOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i <= 0 || i === name.length - 1 ? "" : name.slice(i + 1).toLowerCase();
}

export function kindOf(name: string): AttachmentKind {
  const ext = extensionOf(name);
  if (ext in IMAGE_TYPES) return "image";
  if (ext === "pdf") return "pdf";
  for (const [kind, list] of GROUPS) if (list.includes(ext)) return kind;
  return "other";
}

/** The type the viewer blob gets, or null when the file must not be opened in the browser (save only). */
export function viewerTypeOf(name: string): string | null {
  const ext = extensionOf(name);
  if (Object.prototype.hasOwnProperty.call(IMAGE_TYPES, ext)) return IMAGE_TYPES[ext]!;
  return ext === "pdf" ? "application/pdf" : null;
}

/** A PDF starts with `%PDF` (within the first 1024 bytes, as readers accept). */
export function looksLikePdf(head: Uint8Array): boolean {
  const n = Math.min(head.length, 1024);
  for (let i = 0; i + 4 <= n; i++) {
    if (head[i] === 0x25 && head[i + 1] === 0x50 && head[i + 2] === 0x44 && head[i + 3] === 0x46)
      return true;
  }
  return false;
}

/** The type of a blob offered for saving: never one a browser would run. */
export const SAVE_TYPE = "application/octet-stream";

/** "812 B", "1.5 KB", "48.0 MB" (binary units, one decimal from KB). */
export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = bytes / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v.toFixed(1)} ${units[u]}`;
}

/** Short label for the type icon: the extension (up to 4 characters, upper case), or a generic one. */
export function badgeLabel(name: string): string {
  const ext = extensionOf(name);
  return ext === "" ? "FILE" : ext.slice(0, 4).toUpperCase();
}

/**
 * Whether an attachment is shown as a chip instead of an editable text box, judged without reading it: by its name
 * (images, PDFs, audio, video, archives and office files always; SVG and HTML always, since they can run script and
 * are never opened), by the stored media type, and by size (text above the limit of the embed box). A file this says
 * no to may still turn out not to be UTF-8 text when the box reads it; the box then asks for a chip as well.
 */
export function shouldShowChip(name: string, size: number, type = ""): boolean {
  const kind = kindOf(name);
  if (kind !== "text" && kind !== "other") return true;
  const mime = type.toLowerCase();
  if (mime.startsWith("image/") || mime.startsWith("audio/") || mime.startsWith("video/")) {
    return true;
  }
  if (mime === "text/html" || mime === "application/xhtml+xml") return true;
  return size > TEXT_MAX_BYTES;
}
