// Bulk actions on the selected notes, with one Undo per action. Notes are changed one after another in the order
// they were selected (each write is awaited, I-27), the whole run sits under `runBulk`, and the toast appears only
// after every write is persisted. A note that cannot be changed (read-only, held by another window, a failed
// write) is skipped and counted; nothing is deleted for good (trash only, I-4).
import { addNoteLabel } from "@postapad/core";
import { useEffect, useState } from "preact/hooks";
import { t } from "../../i18n";
import { getLabelDefs } from "../../labels/store";
import type { NoteEntry } from "../../notes/model";
import {
  archiveNote,
  canWrite,
  flushPending,
  getEntry,
  getText,
  moveNote,
  restoreNote,
  runBulk,
  saveText,
  setPinned,
  trashNote,
  unarchiveNote,
} from "../../notes/store";
import { showToast } from "../../shell/toast";

export type BulkKind = "pin" | "unpin" | "archive" | "unarchive" | "move" | "label" | "trash";

/** What a bulk action needs from the notes store; tests pass a fake. */
export interface BulkOps {
  canWrite(): boolean;
  entry(id: string): NoteEntry | undefined;
  run<T>(fn: () => Promise<T>): Promise<T>;
  /** Saves the text typed into the note so far (before it is read or restored). */
  flush(id: string): Promise<void>;
  setPinned(id: string, pinned: boolean): Promise<void>;
  archive(id: string): Promise<void>;
  unarchive(id: string): Promise<void>;
  move(id: string, group: string): Promise<void>;
  /** False when another window kept the note. */
  trash(id: string): Promise<boolean>;
  restore(id: string): Promise<void>;
  read(id: string): Promise<{ text: string; rev: string }>;
  /** Writes `text` only when the note is still at `expectedRev`; resolves to the new rev. */
  write(id: string, text: string, expectedRev: string): Promise<string>;
  labelNames(): string[];
}

export const storeOps: BulkOps = {
  canWrite,
  entry: getEntry,
  run: runBulk,
  flush: flushPending,
  setPinned,
  archive: archiveNote,
  unarchive: unarchiveNote,
  move: moveNote,
  trash: trashNote,
  restore: restoreNote,
  read: getText,
  write: saveText,
  labelNames: () => getLabelDefs().map((d) => d.name),
};

export interface BulkChange {
  id: string;
  /** Puts this note back as it was. Rejects when it cannot (for example the note changed since). */
  undo(): Promise<void>;
}
export interface BulkRun {
  changed: BulkChange[];
  skipped: number;
}

/** The pin and archive buttons flip: unpin / unarchive when every note already is. */
export function pinKind(entries: readonly NoteEntry[]): "pin" | "unpin" {
  return entries.length > 0 && entries.every((e) => e.pinned) ? "unpin" : "pin";
}
export function archiveKind(entries: readonly NoteEntry[]): "archive" | "unarchive" {
  return entries.length > 0 && entries.every((e) => e.archived) ? "unarchive" : "archive";
}

// Bulk runs form one serial queue: a bar button, a key or a toast Undo waits for the run before it (I-27).
let queue: Promise<unknown> = Promise.resolve();
let pending = 0;
const busyListeners = new Set<() => void>();
export const isBulkBusy = (): boolean => pending > 0;
export function subscribeBulkBusy(fn: () => void): () => void {
  busyListeners.add(fn);
  return () => busyListeners.delete(fn);
}
export function useBulkBusy(): boolean {
  const [, set] = useState(0);
  useEffect(() => subscribeBulkBusy(() => set((n) => n + 1)), []);
  return pending > 0;
}
export function serial<T>(fn: () => Promise<T>): Promise<T> {
  pending++;
  busyListeners.forEach((l) => l());
  const done = () => {
    pending--;
    busyListeners.forEach((l) => l());
  };
  const r = queue.then(fn, fn);
  queue = r.then(done, done);
  return r;
}

/** Applies `kind` to each id in order. `arg` is the group path (move) or the label name (label). */
export async function applyBulk(
  kind: BulkKind,
  ids: readonly string[],
  arg: string,
  ops: BulkOps = storeOps,
): Promise<BulkRun> {
  return serial(() => applyNow(kind, ids, arg, ops));
}

async function applyNow(
  kind: BulkKind,
  ids: readonly string[],
  arg: string,
  ops: BulkOps,
): Promise<BulkRun> {
  const out: BulkRun = { changed: [], skipped: 0 };
  if (!ops.canWrite()) return { changed: [], skipped: ids.length };
  await ops.run(async () => {
    for (const id of ids) {
      try {
        const change = await applyOne(kind, id, arg, ops);
        if (change === "skip") out.skipped++;
        else if (change !== null) out.changed.push(change);
      } catch (err) {
        console.warn("bulk action skipped a note", err);
        out.skipped++;
      }
    }
  });
  return out;
}

/** null = nothing to do for this note (already in the target state); "skip" = could not be changed. */
async function applyOne(
  kind: BulkKind,
  id: string,
  arg: string,
  ops: BulkOps,
): Promise<BulkChange | "skip" | null> {
  const e = ops.entry(id);
  if (e?.trashedAt !== null) return "skip";
  if (kind === "trash") {
    if (!(await ops.trash(id))) return "skip"; // another window kept it; its notice was shown
    return { id, undo: () => ops.restore(id) };
  }
  if (e.readOnly) return "skip";
  switch (kind) {
    case "pin":
    case "unpin": {
      const want = kind === "pin";
      if (e.pinned === want) return null;
      await ops.setPinned(id, want);
      return { id, undo: () => ops.setPinned(id, !want) };
    }
    case "archive":
    case "unarchive": {
      const want = kind === "archive";
      if (e.archived === want) return null;
      await (want ? ops.archive(id) : ops.unarchive(id));
      return { id, undo: () => (want ? ops.unarchive(id) : ops.archive(id)) };
    }
    case "move": {
      if (e.group === arg) return null;
      const from = e.group;
      await ops.move(id, arg);
      return {
        id,
        undo: async () => {
          if (ops.entry(id)?.group !== arg) throw new Error("the note is no longer in the group");
          await ops.move(id, from);
        },
      };
    }
    case "label": {
      await ops.flush(id); // text typed just before is saved first, so the rev read is the current one
      const { text, rev } = await ops.read(id);
      const next = addNoteLabel(text, arg, ops.labelNames()); // null: cannot be added; throws when read-only
      if (next === null) return "skip";
      const written = await ops.write(id, next, rev);
      return {
        id,
        undo: async () => {
          await ops.flush(id); // typed since: the rev moves on and the write below refuses
          await ops.write(id, text, written);
        },
      };
    }
  }
}

/** Undoes `changed` newest first, under one run. Resolves to how many notes could not be put back. */
export async function undoBulk(
  changed: readonly BulkChange[],
  ops: Pick<BulkOps, "run"> = storeOps,
): Promise<number> {
  return serial(async () => {
    let failed = 0;
    await ops.run(async () => {
      for (const c of [...changed].reverse()) {
        try {
          await c.undo();
        } catch (err) {
          console.warn("undo skipped a note", err);
          failed++;
        }
      }
    });
    return failed;
  });
}

const DONE: Record<BulkKind, () => (n: number) => string> = {
  pin: () => (count) => t("dash.toast.pinned", "Pinned {count} notes", { count }),
  unpin: () => (count) => t("dash.toast.unpinned", "Unpinned {count} notes", { count }),
  archive: () => (count) => t("dash.toast.archived", "Archived {count} notes", { count }),
  unarchive: () => (count) => t("dash.toast.unarchived", "Unarchived {count} notes", { count }),
  move: () => (count) => t("dash.toast.moved", "Moved {count} notes", { count }),
  label: () => (count) => t("dash.toast.labelled", "Added the label to {count} notes", { count }),
  trash: () => (count) => t("dash.toast.trashed", "Moved {count} notes to trash", { count }),
};

/** The toast text: "{verb} {n} notes", plus "{skipped} skipped" when any. */
export function bulkMessage(kind: BulkKind, run: BulkRun): string {
  const skipped =
    run.skipped > 0 ? t("dash.toast.skipped", "{count} skipped", { count: run.skipped }) : "";
  if (run.changed.length === 0) return skipped;
  const done = DONE[kind]()(run.changed.length);
  return skipped ? `${done}, ${skipped}` : done;
}

/** Runs the action and shows its single toast (with Undo when something changed). Resolves when persisted. */
export async function runBulkAction(
  kind: BulkKind,
  ids: readonly string[],
  arg = "",
  ops: BulkOps = storeOps,
): Promise<BulkRun> {
  const run = await applyBulk(kind, ids, arg, ops);
  const message = bulkMessage(kind, run);
  if (message === "") return run;
  showToast(
    message,
    run.changed.length === 0
      ? undefined
      : {
          label: t("toast.undo", "Undo"),
          run: () =>
            void undoBulk(run.changed, ops)
              .then((failed) => {
                if (failed > 0)
                  showToast(
                    t(
                      "dash.toast.undoSkipped",
                      "{count} notes changed since and were left as they are",
                      { count: failed },
                    ),
                  );
              })
              .catch((err: unknown) => console.warn("undo failed", err)),
        },
    run.changed.length === 0 ? undefined : 7000,
  );
  return run;
}
