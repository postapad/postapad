// "Split into notes": cuts the chosen heading sections out of the open note into ordinary notes of their own and
// leaves one embed (or link) line for each in the parent. Order (data safety): every new note is created first, then
// the parent is saved against the revision that was read; when that fails, the new notes go to the Trash (never
// deleted) and the parent is untouched. Undo restores the parent while it is still as this command left it.
import {
  formatDateTime,
  groupJoin,
  matchAttachment,
  nameProblem,
  noteTopics,
  parseNote,
  sanitizeTitle,
  updateMetadata,
} from "@postapad/core";
import { t } from "../i18n";
import { showToast } from "../shell/toast";
import {
  movedAnchors,
  parentAfterSplit,
  planSplit,
  repointLinks,
  type SplitPlan,
} from "../views/split/plan";
import { backlinksOf } from "./backlinks";
import { withNotesHandedOver } from "./handover";
import {
  createNote,
  flushPending,
  getBackend,
  getEntry,
  readNote,
  saveText,
  trashNote,
} from "./store";

export type SplitMode = "inline" | "link";

export interface SplitRequest {
  /** The note, and its text and revision as the dialog read them. */
  readonly id: string;
  readonly text: string;
  readonly rev: string;
  readonly level: number;
  readonly picked: readonly number[];
  readonly mode: SplitMode;
  /** Where the new notes go: the parent's group, or a subgroup named after the parent. */
  readonly where?: SplitWhere;
  /** Give the new notes the parent's topics. */
  readonly topics?: boolean;
}

export type SplitWhere = "same" | "subgroup";

/** The group a split puts its notes in: the parent's own, or a subgroup named after the parent's title. */
export function splitGroup(parent: string, title: string, where: SplitWhere): string {
  if (where === "same") return parent;
  const name = sanitizeTitle(title);
  return groupJoin(parent, nameProblem(name) === null ? name : "Notes");
}

export type SplitOutcome =
  | { readonly ok: true; readonly ids: string[]; readonly repoint: RepointPlan | null }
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
  const entry = getEntry(req.id);
  const group = splitGroup(
    entry?.group ?? "",
    entry && !entry.untitled ? entry.title : "",
    req.where ?? "same",
  );
  const topics = req.topics === true ? [...noteTopics(parseNote(req.text).metadata.known)] : [];
  const made: string[] = [];
  try {
    for (const c of plan.children) {
      const id = await createNote(c.body, { open: false, group, labels: c.labels, topics });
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
    return { ok: true, ids: made, repoint: await planRepoint(req, plan, made) };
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

/** Notes (not the split note, not the new ones) with `[[PARENT#Heading]]` links to a heading that moved. */
export interface RepointPlan {
  readonly parent: string;
  readonly moved: ReadonlyMap<string, string>;
  readonly notes: { id: string; title: string; count: number }[];
}

async function planRepoint(
  req: SplitRequest,
  plan: SplitPlan,
  ids: readonly string[],
): Promise<RepointPlan | null> {
  try {
    const moved = movedAnchors(req.text, plan, ids);
    if (moved.size === 0) return null;
    const skip = new Set([req.id.toUpperCase(), ...ids.map((i) => i.toUpperCase())]);
    const sources = [...new Set(backlinksOf(req.id.toUpperCase()).map((b) => b.source))].filter(
      (s) => !skip.has(s.toUpperCase()),
    );
    const notes: RepointPlan["notes"] = [];
    for (const source of sources) {
      const rec = await readNote(source);
      if (!rec || rec.trashedAt != null || rec.readOnly != null) continue;
      const { count } = repointLinks(rec.text, req.id, moved);
      if (count > 0) {
        const e = getEntry(rec.id);
        notes.push({ id: rec.id, title: e && !e.untitled ? e.title : "", count });
      }
    }
    return notes.length === 0 ? null : { parent: req.id, moved, notes };
  } catch (err) {
    console.warn("split: could not look for links to the moved headings", err);
    return null;
  }
}

/** Points the links of the chosen notes at the new notes. Each note is saved against the revision it was read at. */
export async function applyRepoint(
  plan: RepointPlan,
  only: ReadonlySet<string>,
): Promise<{ notes: number; links: number; skipped: number }> {
  const result = { notes: 0, links: 0, skipped: 0 };
  for (const n of plan.notes) {
    if (!only.has(n.id)) continue;
    try {
      await flushPending(n.id);
      const rec = await readNote(n.id);
      if (!rec || rec.trashedAt != null || rec.readOnly != null) {
        result.skipped++;
        continue;
      }
      const r = repointLinks(rec.text, plan.parent, plan.moved);
      if (r.count === 0) continue;
      let next = r.text;
      try {
        next = updateMetadata(next, { updated: formatDateTime(new Date()) });
      } catch {
        // Invalid frontmatter: only the links are rewritten.
      }
      await saveText(rec.id, next, rec.rev);
      result.notes++;
      result.links += r.count;
    } catch (err) {
      console.warn("split: a note with links was not written", err);
      result.skipped++;
    }
  }
  return result;
}
