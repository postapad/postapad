// Import planning for an opened share bundle (docs/SHARE.md, "Importing"). It never overwrites: a note whose id
// is free is imported, an identical copy of a stored note is skipped, and a different note with a taken id is
// either kept as a copy with a new id (default) or skipped. There is no "replace" action at all.
import { sha256Hex, utf8Encode } from "./bytes";
import type { ShareItemVerdict } from "./manifest";
import type { ShareBundle } from "./bundle";

export type ShareConflictChoice = "keep-both" | "skip";

export type ShareNoteAction =
  /** The id is free: store the note as is. */
  | "import"
  /** The id is taken by a different note: store a copy under a new id (the caller assigns it). */
  | "import-copy"
  /** A stored note (trash included) has exactly these bytes. */
  | "skip-identical"
  /** The id is taken by a different note and the user chose to skip. */
  | "skip-conflict";

export interface SharePlannedNote {
  readonly path: string;
  /** Upper case. */
  readonly id: string;
  readonly data: Uint8Array;
  readonly action: ShareNoteAction;
}

export interface SharePlannedAttachment {
  readonly path: string;
  /** Upper case; for `import-copy` the caller stores it under the copy's new id. */
  readonly noteId: string;
  /** File name inside the note's attachment folder. */
  readonly name: string;
  readonly data: Uint8Array;
  /** Follows its note: `skip` when the note is skipped or refused. */
  readonly action: "import" | "import-copy" | "skip";
}

export interface ShareRefusedItem {
  readonly list: "notes" | "attachments" | "vaultFiles";
  readonly path: string | null;
  readonly verdict: Exclude<ShareItemVerdict, "ok">;
}

export interface ShareImportPlan {
  readonly notes: readonly SharePlannedNote[];
  readonly attachments: readonly SharePlannedAttachment[];
  /** Verified vault files (label definitions): merged by the caller, never written over the vault's own. */
  readonly vaultFiles: readonly { readonly path: string; readonly data: Uint8Array }[];
  readonly refused: readonly ShareRefusedItem[];
  /** Notes whose id is taken by a different note (before the choice is applied). */
  readonly conflicts: number;
}

/** SHA-256 of a stored note's text as UTF-8, the value `existing` maps ids to. */
export function noteTextSha256(text: string): string {
  return sha256Hex(utf8Encode(text));
}

/** Notes whose id is taken by a different stored note: ask the user once when this is not zero. */
export function countShareConflicts(
  bundle: ShareBundle,
  existing: ReadonlyMap<string, string>,
): number {
  return planShareImport(bundle, existing).conflicts;
}

/**
 * Plans the import of an opened bundle. `existing` maps every stored note id (upper case, trash included) to the
 * SHA-256 of its stored bytes (`noteTextSha256`). Only `ok` items are planned; the rest are listed in `refused`.
 */
export function planShareImport(
  bundle: ShareBundle,
  existing: ReadonlyMap<string, string>,
  choice: ShareConflictChoice = "keep-both",
): ShareImportPlan {
  const refused: ShareRefusedItem[] = [];
  const notes: SharePlannedNote[] = [];
  const noteAction = new Map<string, ShareNoteAction>();
  let conflicts = 0;
  for (const it of bundle.notes) {
    if (it.verdict !== "ok" || it.data === null || it.path === null || it.id === null) {
      if (it.verdict !== "ok") refused.push({ list: "notes", path: it.path, verdict: it.verdict });
      continue;
    }
    const id = it.id.toUpperCase();
    const stored = existing.get(id);
    let action: ShareNoteAction;
    if (stored === undefined) action = "import";
    else if (stored === sha256Hex(it.data)) action = "skip-identical";
    else {
      conflicts++;
      action = choice === "keep-both" ? "import-copy" : "skip-conflict";
    }
    noteAction.set(id, action);
    notes.push({ path: it.path, id, data: it.data, action });
  }
  const attachments: SharePlannedAttachment[] = [];
  for (const it of bundle.attachments) {
    if (it.verdict !== "ok" || it.data === null || it.path === null || it.noteId === null) {
      if (it.verdict !== "ok")
        refused.push({ list: "attachments", path: it.path, verdict: it.verdict });
      continue;
    }
    const noteId = it.noteId.toUpperCase();
    const a = noteAction.get(noteId);
    attachments.push({
      path: it.path,
      noteId,
      name: it.path.slice(it.path.lastIndexOf("/") + 1),
      data: it.data,
      action: a === "import" || a === "import-copy" ? a : "skip",
    });
  }
  const vaultFiles: { path: string; data: Uint8Array }[] = [];
  for (const it of bundle.vaultFiles) {
    if (it.verdict !== "ok")
      refused.push({ list: "vaultFiles", path: it.path, verdict: it.verdict });
    else if (it.data !== null && it.path !== null)
      vaultFiles.push({ path: it.path, data: it.data });
  }
  return { notes, attachments, vaultFiles, refused, conflicts };
}
