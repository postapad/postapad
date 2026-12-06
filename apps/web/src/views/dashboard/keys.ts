// Keyboard on the dashboard table and the dashboard commands. The table is one focus stop (the scroller); the arrow
// keys move a row cursor, Space toggles the cursor row, Enter opens it. Single-key commands (S, A, Delete) never fire
// while an IME composes or when the target is a text field. The pin key comes from the command registry (P-9).
import { t } from "../../i18n";
import { isImeProcessKey } from "../../ime-key";
import { getCommand, registerCommand, runCommand, shortcutSpecs } from "../../commands/registry";
import { keyName, matchShortcut } from "../../commands/keymap";
import { isMac } from "../../commands/platform";
import type { NoteEntry } from "../../notes/model";
import { navigateIndex } from "../../notes/virtual";
import { archiveWithUndo, trashWithUndo, unarchiveWithUndo } from "../../notes/commands";
import { canWrite, getEntry, setPinned } from "../../notes/store";
import { getOpenView } from "../store";
import { archiveKind, pinKind, runBulkAction } from "./bulk";
import { openFromDashboard } from "./Row";
import {
  clearSelection,
  getSelectedIds,
  replaceWithRange,
  selectAllShown,
  syncShown,
  toggleSelected,
} from "./selection";
import { setCursor } from "./state";

export const PIN_COMMAND = "dashboard.pin";

interface TableCtx {
  rows: readonly NoteEntry[];
  cursor: number;
  pageRows: number;
}
/** The rows and cursor of the last key the table saw: the pin command (menu, palette) acts on them. */
let lastCtx: Pick<TableCtx, "rows" | "cursor"> | null = null;

const TEXT_TARGET = "input, textarea, select, [contenteditable]";
const CLICKABLE = "input, textarea, select, button, a, [contenteditable]";
const isIn = (e: KeyboardEvent, selector: string): boolean =>
  e.target instanceof Element && e.target.closest(selector) !== null;

/** Puts the keyboard back on the table (after a bar button or an action removed what had it). */
export function focusTable(): void {
  document
    .querySelector<HTMLElement>('[data-testid="dash-scroll"]')
    ?.focus({ preventScroll: true });
}

/** The selected ids, else the cursor row's id. */
function targetIds(ctx: Pick<TableCtx, "rows" | "cursor">): readonly string[] {
  const sel = getSelectedIds();
  if (sel.length > 0) return sel;
  const row = ctx.rows[ctx.cursor];
  return row ? [row.id] : [];
}

/** Pin or unpin the selection (one Undo), else the cursor row (no toast, like the pin star). */
export async function pinTargets(ctx: Pick<TableCtx, "rows" | "cursor">): Promise<void> {
  if (!canWrite()) return;
  const ids = targetIds(ctx);
  if (ids.length === 0) return;
  if (getSelectedIds().length > 0) {
    const entries = ids.map((id) => getEntry(id)).filter((e): e is NoteEntry => e !== undefined);
    await runBulkAction(pinKind(entries), ids);
    return;
  }
  const e = getEntry(ids[0]!);
  if (e && !e.readOnly) await setPinned(e.id, !e.pinned);
}

async function archiveTargets(ctx: Pick<TableCtx, "rows" | "cursor">): Promise<void> {
  if (!canWrite()) return;
  if (getSelectedIds().length > 0) {
    const entries = getSelectedIds()
      .map((id) => getEntry(id))
      .filter((e): e is NoteEntry => e !== undefined);
    await runBulkAction(archiveKind(entries), getSelectedIds());
    return;
  }
  const e = ctx.rows[ctx.cursor];
  if (!e || e.readOnly || e.trashedAt !== null) return;
  await (e.archived ? unarchiveWithUndo(e.id) : archiveWithUndo(e.id));
}

async function trashTargets(ctx: Pick<TableCtx, "rows" | "cursor">): Promise<void> {
  if (!canWrite()) return;
  if (getSelectedIds().length > 0) {
    await runBulkAction("trash", getSelectedIds());
    return;
  }
  const e = ctx.rows[ctx.cursor];
  if (e?.trashedAt === null) await trashWithUndo(e.id);
}

const warn = (err: unknown) => console.warn("dashboard action failed", err);

/** Handles one key on the table; true when the key was used. */
export function handleTableKey(e: KeyboardEvent, ctx: TableCtx): boolean {
  if (e.isComposing || isImeProcessKey(e)) return false;
  lastCtx = { rows: ctx.rows, cursor: ctx.cursor };
  if (isIn(e, TEXT_TARGET)) return false;
  const used = (): true => {
    e.preventDefault();
    e.stopPropagation();
    return true;
  };

  if (e.key === "Escape") {
    if (getSelectedIds().length === 0) return false; // the pane closes
    clearSelection();
    return used();
  }
  const count = ctx.rows.length;
  if (count === 0) return false;
  const cursor = Math.min(ctx.cursor, count - 1);
  const mod = isMac() ? e.metaKey : e.ctrlKey;

  if (mod && !e.altKey && !e.shiftKey && keyName(e) === "a") {
    syncShown(ctx.rows.map((r) => r.id));
    selectAllShown();
    return used();
  }
  if (mod || e.altKey) return false;

  // Cursor movement; Shift extends the selection with the cursor.
  const next = navigateIndex(e.key, cursor, count, ctx.pageRows);
  if (next !== null) {
    syncShown(ctx.rows.map((r) => r.id));
    if (e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown"))
      replaceWithRange(cursor, next);
    else if (e.shiftKey) return false;
    setCursor(next);
    return used();
  }
  if (e.shiftKey) return false;

  const row = ctx.rows[cursor]!;
  if (e.key === " ") {
    if (isIn(e, CLICKABLE)) return false; // the focused control takes Space itself
    toggleSelected(row.id);
    return used();
  }
  if (e.key === "Enter") {
    if (isIn(e, CLICKABLE)) return false;
    openFromDashboard(row.id);
    return used();
  }
  const del = e.key === "Delete" || (e.key === "Backspace" && isMac());
  if (del) {
    void trashTargets({ rows: ctx.rows, cursor }).then(focusTable).catch(warn);
    return used();
  }
  const pin = getCommand(PIN_COMMAND);
  if (pin && shortcutSpecs(pin).some((spec) => matchShortcut(e, spec, isMac()))) {
    void runCommand(PIN_COMMAND).then(focusTable);
    return used();
  }
  if (keyName(e) === "a") {
    void archiveTargets({ rows: ctx.rows, cursor }).then(focusTable).catch(warn);
    return used();
  }
  return false;
}

export function registerDashboardCommands(): void {
  registerCommand({
    id: PIN_COMMAND,
    title: () => t("cmd.dashboard.pin", "Pin or unpin the notes in the dashboard"),
    shortcut: "S",
    displayOnly: true, // handled by the table, which only has the keyboard while it is focused
    enabled: () => getOpenView() === "dashboard" && canWrite(),
    run: async () => {
      await pinTargets(lastCtx ?? { rows: [], cursor: 0 });
    },
  });
}
