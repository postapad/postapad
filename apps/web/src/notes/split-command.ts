// "Split into notes": cuts the chosen heading sections out of the open note into ordinary notes of their own and
// leaves one embed (or link) line for each in the parent. Order (data safety): every new note is created first, then
// the parent is saved against the revision that was read; when that fails, the new notes go to the Trash (never
// deleted) and the parent is untouched. Undo restores the parent while it is still as this command left it.
import { matchAttachment } from "@postapad/core";
import { t } from "../i18n";
import { showToast } from "../shell/toast";
import { parentAfterSplit, planSplit, type SplitPlan } from "../views/split/plan";
import { withNotesHandedOver } from "./handover";
import { createNote, getBackend, getEntry, readNote, saveText, trashNote } from "./store";

export type SplitMode = "inline" | "link";

export interface SplitRequest {
  /** The note, and its text and revision as the dialog read them. */
  readonly id: string;
  readonly text: string;
  readonly rev: string;
  readonly level: number;
  readonly picked: readonly number[];
  readonly mode: SplitMode;
}

export type SplitOutcome =
  | { readonly ok: true; readonly ids: string[] }
  | { readonly ok: false; readonly reason: "nothing" | "kept" | "failed" };

/** Copies the attachments the part embeds from the parent to the new note (the parent keeps its own copies). */
async function copyAttachments(from: string, to: string, names: readonly string[]): Promise<void> {
  if (names.length === 0) return;
  const b = getBackend();
  const stored = await b.listBlobs(from);
  for (const name of names) {
    const hit = matchAttachment(
      name,
      stored.map((s) => s.name),
    );
    const info = hit === null ? undefined : stored.find((s) => s.name === hit);
    if (hit === null || !info) continue; // an embed of a file that is not stored: nothing to copy
    const bytes = await b.getBlob(from, hit);
    await b.putBlob(to, hit, bytes, { type: info.type || "application/octet-stream" });
  }
}

/** Moves notes created by a failed split to the Trash. Never a hard delete. */
async function discard(ids: readonly string[]): Promise<void> {
  for (const id of ids) {
    try {
      await trashNote(id);
    } catch (err) {
      console.warn("split: could not trash a new note", err);
    }
  }
}

export async function runSplit(req: SplitRequest): Promise<SplitOutcome> {
  const plan: SplitPlan = planSplit(req.text, req.level, req.picked);
  if (plan.children.length === 0) return { ok: false, reason: "nothing" };
  const group = getEntry(req.id)?.group ?? "";
  const made: string[] = [];
  try {
    for (const c of plan.children) {
      const id = await createNote(c.body, { open: false, group, labels: c.labels });
      made.push(id);
      await copyAttachments(req.id, id, c.attachments);
    }
    const next = parentAfterSplit(plan, made, req.mode);
    const saved = await withNotesHandedOver(
      [req.id],
      () => saveText(req.id, next, req.rev),
      () => void runSplit(req).catch((err: unknown) => console.warn("split failed", err)),
    );
    if (!saved.ok) {
      await discard(made);
      return { ok: false, reason: "kept" };
    }
    const created = await Promise.all(made.map((id) => readNote(id)));
    showToast(
      t("split.done", "Split into {n} notes.", { n: made.length }),
      {
        label: t("toast.undo", "Undo"),
        run: () =>
          void undoSplit(
            req.id,
            req.text,
            next,
            made.map((id, i) => ({ id, text: created[i]?.text ?? null })),
          ).catch((err: unknown) => console.warn("split undo failed", err)),
      },
      12000,
    );
    return { ok: true, ids: made };
  } catch (err) {
    console.warn("split failed", err);
    await discard(made);
    return { ok: false, reason: "failed" };
  }
}

/**
 * Puts the parent back while it still reads as the split left it; new notes that were not edited since go to the
 * Trash, edited ones are kept (the notice says how many).
 */
async function undoSplit(
  parent: string,
  original: string,
  afterSplit: string,
  children: readonly { id: string; text: string | null }[],
): Promise<void> {
  const rec = await readNote(parent);
  if (rec?.text !== afterSplit) {
    showToast(t("split.undo.changed", "The note changed since, so the split was not undone."));
    return;
  }
  await saveText(parent, original, rec.rev);
  let kept = 0;
  for (const c of children) {
    const now = await readNote(c.id);
    if (now?.trashedAt !== null) continue; // gone or already in the Trash
    if (c.text !== null && now.text === c.text) await trashNote(c.id);
    else kept++;
  }
  showToast(
    kept === 0
      ? t("split.undo.done", "Split undone.")
      : t("split.undo.kept", "Split undone. {n} new notes were edited, so they were kept.", {
          n: kept,
        }),
  );
}
