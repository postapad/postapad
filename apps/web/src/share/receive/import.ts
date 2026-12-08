// Importing a received share bundle (docs/SHARE.md sections 6 and 7) through the core import plan. Nothing here can
// change or replace what the vault already holds: the target below only adds notes, adds attachments to notes this
// import just created, and adds label definitions the vault does not have. Identical notes are skipped; a different
// note with a taken id is kept as a copy with a new id (the default) or skipped.
import {
  LABEL_COLORS,
  openShareBundle,
  parseLabelsFile,
  planShareImport,
  resolveLabels,
  sha256Hex,
  utf8Encode,
  type LabelColor,
  type ShareBundle,
  type ShareConflictChoice,
  type ShareImportPlan,
  type ShareOpenResult,
} from "@postapad/core";

/** A label definition to add. */
export interface NewLabel {
  readonly name: string;
  readonly color: LabelColor;
}

/**
 * Everything a share import may do to the vault. There is deliberately no method that writes to an existing note,
 * attachment or label: an import adds, it never overwrites.
 */
export interface ShareImportTarget {
  /** Stored text of the notes with these ids (trash included); ids with no stored note are left out. */
  existingTexts(ids: readonly string[]): Promise<ReadonlyMap<string, string>>;
  /** Stores new notes; per item the stored note's id, or null when it could not be stored. Never replaces a note. */
  addNotes(items: readonly { text: string; group: string }[]): Promise<(string | null)[]>;
  /** Stores an attachment of a note that this import created. */
  addAttachment(noteId: string, name: string, data: Uint8Array): Promise<void>;
  /** Names of the label definitions the vault has now. */
  labelNames(): readonly string[];
  /** Appends label definitions the vault does not have. */
  addLabels(labels: readonly NewLabel[]): Promise<boolean>;
  /** A fresh note id (ULID). */
  newId(): string;
  /** The text of a note with a new id; every other byte stays. */
  withNewId(text: string, id: string): string;
}

export interface ShareImportSummary {
  /** Notes stored under their own id. */
  imported: number;
  /** Notes stored as a copy with a new id because their id was taken by a different note. */
  keptBoth: number;
  /** Notes already here byte for byte. */
  identical: number;
  /** Notes skipped because their id was taken and the choice was "skip". */
  skipped: number;
  attachments: number;
  labelsAdded: number;
  /** Items the bundle check refused. */
  refused: number;
  /** Items that could not be stored. */
  failed: number;
}

export type OpenedShare =
  | { readonly ok: true; readonly bundle: ShareBundle; readonly conflicts: number }
  | {
      readonly ok: false;
      readonly error: "plain-zip" | Extract<ShareOpenResult, { status: "invalid" }>["error"];
    };

/** The group of a note path (`a/b/note.md` → `a/b`; a root note → `""`). */
export function groupOfPath(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

async function existingHashes(
  bundle: ShareBundle,
  target: ShareImportTarget,
): Promise<Map<string, string>> {
  const ids = [
    ...new Set(
      bundle.notes.flatMap((n) => (n.verdict === "ok" && n.id ? [n.id.toUpperCase()] : [])),
    ),
  ];
  const texts = ids.length > 0 ? await target.existingTexts(ids) : new Map<string, string>();
  const out = new Map<string, string>();
  for (const [id, text] of texts) out.set(id.toUpperCase(), sha256Hex(utf8Encode(text)));
  return out;
}

/** Opens received bytes as a share bundle and counts the conflicts (ask the user once when not zero). */
export async function openReceived(
  bytes: Uint8Array,
  target: ShareImportTarget,
): Promise<OpenedShare> {
  const r = openShareBundle(bytes);
  if (r.status === "invalid") return { ok: false, error: r.error };
  if (r.kind === "plain") return { ok: false, error: "plain-zip" };
  const plan = planShareImport(r, await existingHashes(r, target));
  return { ok: true, bundle: r, conflicts: plan.conflicts };
}

/** Label definitions from the bundle's labels file that the vault does not have yet (names compared NFC, any case). */
export function missingLabels(plan: ShareImportPlan, have: readonly string[]): NewLabel[] {
  const file = plan.vaultFiles.find((f) => f.path === ".postapad/labels.json");
  if (!file) return [];
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(file.data);
  } catch {
    return [];
  }
  const parsed = parseLabelsFile(text);
  if (parsed.status !== "valid") return [];
  const key = (n: string): string => n.normalize("NFC").toLowerCase();
  const known = new Set(have.map(key));
  const out: NewLabel[] = [];
  for (const l of resolveLabels(parsed.entries)) {
    if (known.has(key(l.name))) continue;
    known.add(key(l.name));
    // The vault keeps the colors it knows; another one shows as gray, as the labels store does.
    const color = (LABEL_COLORS as readonly string[]).includes(l.color)
      ? (l.color as LabelColor)
      : "gray";
    out.push({ name: l.name, color });
  }
  return out;
}

/**
 * What earlier passes over the same bundle already settled, so a retry stores only what is missing: a note that was
 * stored (or found identical, or skipped by choice) is not stored again, not even as another copy, and an attachment
 * that was stored is not added twice. Each pass updates it.
 */
export interface ImportProgress {
  /** Bundle note id → the id it was stored under (null: identical here or skipped, nothing stored). */
  readonly notes: Map<string, string | null>;
  /** `noteId|name` of the attachments that were stored. */
  readonly attachments: Set<string>;
}

export const newImportProgress = (): ImportProgress => ({
  notes: new Map(),
  attachments: new Set(),
});

/** Adds the counts of a retry to those of the passes before (problem counts are the latest pass's). */
export function addSummaries(a: ShareImportSummary, b: ShareImportSummary): ShareImportSummary {
  return {
    imported: a.imported + b.imported,
    keptBoth: a.keptBoth + b.keptBoth,
    identical: a.identical + b.identical,
    skipped: a.skipped + b.skipped,
    attachments: a.attachments + b.attachments,
    labelsAdded: a.labelsAdded + b.labelsAdded,
    refused: b.refused,
    failed: b.failed,
  };
}

/**
 * Imports an opened bundle. Never changes or deletes anything stored; every item ends up counted. `progress` (from an
 * earlier pass over the same bundle) makes it store only what is still missing.
 */
export async function importShare(
  bundle: ShareBundle,
  choice: ShareConflictChoice,
  target: ShareImportTarget,
  progress: ImportProgress = newImportProgress(),
): Promise<ShareImportSummary> {
  const plan = planShareImport(bundle, await existingHashes(bundle, target), choice);
  const sum: ShareImportSummary = {
    imported: 0,
    keptBoth: 0,
    identical: 0,
    skipped: 0,
    attachments: 0,
    labelsAdded: 0,
    refused: plan.refused.length,
    failed: 0,
  };
  const toStore: { id: string; text: string; group: string; copy: boolean }[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const n of plan.notes) {
    if (progress.notes.has(n.id)) continue; // settled by an earlier pass
    switch (n.action) {
      case "skip-identical":
        sum.identical++;
        progress.notes.set(n.id, null);
        break;
      case "skip-conflict":
        sum.skipped++;
        progress.notes.set(n.id, null);
        break;
      case "import":
      case "import-copy": {
        let text: string;
        try {
          text = decoder.decode(n.data);
        } catch {
          sum.failed++;
          break;
        }
        const copy = n.action === "import-copy";
        toStore.push({
          id: n.id,
          text: copy ? target.withNewId(text, target.newId()) : text,
          group: groupOfPath(n.path),
          copy,
        });
        break;
      }
    }
  }
  // The id each planned note was stored under (a copy gets its new one); attachments follow it.
  const storedAs = new Map<string, string>();
  for (const [bundleId, id] of progress.notes) if (id !== null) storedAs.set(bundleId, id);
  if (toStore.length > 0) {
    const ids = await target.addNotes(toStore.map((s) => ({ text: s.text, group: s.group })));
    toStore.forEach((s, i) => {
      const id = ids[i] ?? null;
      if (id === null) {
        sum.failed++;
        return;
      }
      storedAs.set(s.id, id);
      progress.notes.set(s.id, id);
      if (s.copy) sum.keptBoth++;
      else sum.imported++;
    });
  }
  for (const a of plan.attachments) {
    if (a.action === "skip") continue;
    const noteId = storedAs.get(a.noteId);
    if (noteId === undefined) continue; // its note was not stored
    const done = `${a.noteId}|${a.name}`;
    if (progress.attachments.has(done)) continue;
    try {
      await target.addAttachment(noteId, a.name, a.data);
      progress.attachments.add(done);
      sum.attachments++;
    } catch {
      sum.failed++;
    }
  }
  // Labels are only the ones still missing, so a retry adds none twice.
  const labels = missingLabels(plan, target.labelNames());
  if (labels.length > 0 && (await target.addLabels(labels))) sum.labelsAdded = labels.length;
  return sum;
}
