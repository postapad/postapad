// Pure planning of a share: which notes a scope means, which labels the notes use, and the bundle bytes.
// Nothing here touches the DOM, storage or the UI language (the bundle never depends on it).
import {
  createLabelsFile,
  findLabelMatches,
  isInGroup,
  shareBundleFileName,
  splitNoteSource,
  writeShareBundle,
  type FilenameStrategy,
  type ShareAttachmentInput,
  type ShareNoteInput,
} from "@postapad/core";
import {
  exportFileName,
  planExport,
  textBytes,
  type ExportBlob,
  type ExportNote,
} from "../io/exportPlan";

/** Which notes go in: the open note, the notes the sidebar lists now, one group with its subgroups, or all. */
export type ShareScope = "current" | "shown" | "group" | "all";

/** What a scope needs to know about the app right now. */
export interface ScopeContext {
  /** The note the share was started for (a note's menu), else the open note. */
  readonly currentId: string | null;
  /** Notes the sidebar lists now, in order. */
  readonly shownIds: readonly string[];
  readonly group: string;
}

export interface ScopeEntry {
  readonly id: string;
  readonly group: string;
  readonly trashedAt: number | null;
}

/** Ids a scope means. Notes in the trash are never shared. */
export function scopeIds(
  scope: ShareScope,
  entries: readonly ScopeEntry[],
  ctx: ScopeContext,
): string[] {
  const live = entries.filter((e) => e.trashedAt === null);
  switch (scope) {
    case "current":
      return live.filter((e) => e.id === ctx.currentId).map((e) => e.id);
    case "shown": {
      const ok = new Set(live.map((e) => e.id));
      return ctx.shownIds.filter((id) => ok.has(id));
    }
    case "group":
      return live.filter((e) => isInGroup(e.group, ctx.group)).map((e) => e.id);
    case "all":
      return live.map((e) => e.id);
  }
}

export interface LabelDefLike {
  readonly name: string;
  readonly color: string;
}

/** The label definitions that at least one of the notes uses, in definition order. */
export function usedLabels(
  texts: readonly string[],
  defs: readonly LabelDefLike[],
): LabelDefLike[] {
  if (defs.length === 0) return [];
  const names = defs.map((d) => d.name);
  const used = new Set<string>();
  for (const text of texts) {
    for (const m of findLabelMatches(splitNoteSource(text).body, names)) used.add(m.name);
  }
  return defs.filter((d) => used.has(d.name));
}

/** `.postapad/labels.json` for the used labels (no hotkey slots: those belong to the receiver), or null for none. */
export function labelsFileText(used: readonly LabelDefLike[]): string | null {
  return used.length === 0
    ? null
    : createLabelsFile(used.map((l) => ({ name: l.name, color: l.color, slot: null })));
}

export interface ShareBuildInput {
  readonly notes: readonly ExportNote[];
  readonly blobs: readonly ExportBlob[];
  readonly labels: readonly LabelDefLike[];
  readonly strategy: FilenameStrategy;
  /** `YYYY-MM-DDTHH:MM:SSZ` (UTC). */
  readonly created: string;
  readonly generator: string;
}

export interface ShareBuilt {
  readonly bytes: Uint8Array;
  /** `<name>.zip`; the encrypted file adds `.age`. */
  readonly fileName: string;
  readonly noteCount: number;
  readonly attachmentCount: number;
  readonly labelNames: readonly string[];
}

/** The `created` stamp of a share made at `now`. */
export const shareCreated = (now: Date): string => now.toISOString().slice(0, 19) + "Z";

/** Builds the share bundle for the notes (and attachments) given. Throws `ShareWriteError` for input the format refuses. */
export function buildShare(input: ShareBuildInput): ShareBuilt {
  const used = usedLabels(
    input.notes.map((n) => n.text),
    input.labels,
  );
  const labelsText = labelsFileText(used);
  const entries = planExport(input.notes, input.strategy, input.blobs, []);
  const sorted = [...input.notes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const notes: ShareNoteInput[] = sorted.map((n, i) => ({
    id: n.id,
    path: entries[i]!.name,
    data: entries[i]!.data,
  }));
  const attachments: ShareAttachmentInput[] = entries.slice(sorted.length).map((e) => ({
    noteId: e.name.split("/")[1]!,
    path: e.name,
    data: e.data,
  }));
  const bytes = writeShareBundle({
    created: input.created,
    generator: input.generator,
    notes,
    attachments,
    ...(labelsText !== null
      ? { vaultFiles: [{ path: ".postapad/labels.json", data: textBytes(labelsText) }] }
      : {}),
  });
  const single = sorted.length === 1 ? exportFileName(sorted[0]!, input.strategy) : undefined;
  return {
    bytes,
    fileName: shareBundleFileName(input.created, single),
    noteCount: notes.length,
    attachmentCount: attachments.length,
    labelNames: used.map((l) => l.name),
  };
}

/** The file name of the encrypted copy of a bundle. */
export const encryptedFileName = (bundleName: string): string => `${bundleName}.age`;

/** Why a passphrase cannot be used, or null. Length counts Unicode code points, like the writer does. */
export function passphraseProblem(passphrase: string, min: number): "short" | null {
  return Array.from(passphrase).length < min ? "short" : null;
}

/** How many code points a passphrase has (for the "n of 12" hint). */
export const passphraseLength = (passphrase: string): number => Array.from(passphrase).length;
