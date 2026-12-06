// Floating bar at the bottom of the table while at least one note is selected: count, Pin/Unpin, Archive/Unarchive,
// Move to group, Add label, Move to trash, Clear selection. Each button is one bulk action with one Undo (bulk.ts).
import { useEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { t, useLang } from "../../i18n";
import { getLabelDefs } from "../../labels/store";
import type { NoteEntry } from "../../notes/model";
import { allEntries, canWrite, getEntry } from "../../notes/store";
import { archiveKind, pinKind, runBulkAction, useBulkBusy, type BulkKind } from "./bulk";
import { isComposingKey } from "../../ime-key";
import { focusTable } from "./keys";
import { clearSelection, pruneSelection, syncShown, useSelection } from "./selection";
import { getDashState, setCursor } from "./state";
import "./selection.css";

function groupPaths(): string[] {
  const out = new Set<string>();
  for (const e of allEntries()) {
    if (e.trashedAt !== null || e.group === "") continue;
    const parts = e.group.split("/");
    for (let i = 1; i <= parts.length; i++) out.add(parts.slice(0, i).join("/"));
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

interface Choice {
  id: string;
  label: string;
}

/** A button that opens a small list above the bar; picking an item runs `onPick(id)`. */
function Popover(p: {
  label: string;
  testid: string;
  items: readonly Choice[];
  empty?: string;
  disabled: boolean;
  onPick: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    root.current?.querySelector<HTMLElement>("button.dash-bulk-item:not(:disabled)")?.focus();
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [open]);
  return (
    <div
      class="dash-bulk-pop"
      ref={root}
      onKeyDown={(e) => {
        if (isComposingKey(e)) return;
        if (e.key === "Escape" && open) {
          e.stopPropagation();
          setOpen(false);
          root.current?.querySelector<HTMLElement>("button")?.focus();
        }
      }}
    >
      <button
        type="button"
        class="btn btn--sm"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={p.disabled}
        data-testid={p.testid}
        onClick={() => setOpen(!open)}
      >
        {p.label}
      </button>
      {open && (
        <div
          class="dash-bulk-menu"
          role="menu"
          aria-label={p.label}
          data-testid={`${p.testid}-menu`}
        >
          {p.items.length === 0 && p.empty && (
            <button type="button" class="dash-bulk-item" disabled>
              {p.empty}
            </button>
          )}
          {p.items.map((it) => (
            <button
              key={it.id}
              type="button"
              role="menuitem"
              class="dash-bulk-item"
              data-testid={`${p.testid}-item`}
              data-id={it.id}
              onClick={() => {
                setOpen(false);
                p.onPick(it.id);
              }}
            >
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function BulkBar(p: { rows: readonly NoteEntry[] }): JSX.Element | null {
  useLang();
  const sel = useSelection();
  const bar = useRef<HTMLDivElement>(null);
  const busy = useBulkBusy();
  syncShown(p.rows.map((r) => r.id));
  useEffect(pruneSelection, [p.rows]);
  // The rows went away (or the view closed): nothing selected stays behind.
  useEffect(
    () => () => {
      clearSelection();
      syncShown([]); // reopening starts from nothing
    },
    [],
  );
  // The list shrank under the cursor: it stays on the row that took the place.
  useEffect(() => {
    const c = getDashState().cursor;
    if (p.rows.length > 0 && c >= p.rows.length) setCursor(p.rows.length - 1);
  }, [p.rows.length]);
  if (sel.length === 0) return null;

  const entries = sel.map((id) => getEntry(id)).filter((e): e is NoteEntry => e !== undefined);
  const pin = pinKind(entries);
  const arch = archiveKind(entries);
  const off = busy || !canWrite();

  const run = (kind: BulkKind, arg = "") => {
    if (busy) return;
    void runBulkAction(kind, sel, arg)
      .catch((err: unknown) => console.warn("bulk action failed", err))
      .finally(() => {
        if (bar.current?.contains(document.activeElement)) focusTable();
      });
  };

  const groups: Choice[] = [
    { id: "", label: t("dash.filter.noGroup", "No group") },
    ...groupPaths().map((g) => ({ id: g, label: g })),
  ];
  const labels: Choice[] = getLabelDefs().map((d) => ({ id: d.name, label: d.name }));

  return (
    <div
      class="dash-bulk"
      ref={bar}
      role="toolbar"
      data-testid="dash-bulk"
      aria-label={t("dash.bulk.selected", "{count} selected", { count: sel.length })}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || isComposingKey(e)) return;
        e.stopPropagation(); // clears the selection; the pane stays open
        clearSelection();
        focusTable();
      }}
    >
      <span class="dash-bulk-count" data-testid="dash-bulk-count" aria-live="polite">
        {t("dash.bulk.selected", "{count} selected", { count: sel.length })}
      </span>
      <button
        type="button"
        class="btn btn--sm"
        disabled={off}
        data-testid="dash-bulk-pin"
        onClick={() => run(pin)}
      >
        {pin === "pin" ? t("dash.bulk.pin", "Pin") : t("dash.bulk.unpin", "Unpin")}
      </button>
      <button
        type="button"
        class="btn btn--sm"
        disabled={off}
        data-testid="dash-bulk-archive"
        onClick={() => run(arch)}
      >
        {arch === "archive"
          ? t("dash.bulk.archive", "Archive")
          : t("dash.bulk.unarchive", "Unarchive")}
      </button>
      <Popover
        label={t("dash.bulk.move", "Move to group…")}
        testid="dash-bulk-move"
        items={groups}
        disabled={off}
        onPick={(g) => run("move", g)}
      />
      <Popover
        label={t("dash.bulk.addLabel", "Add label…")}
        testid="dash-bulk-label"
        items={labels}
        empty={t("dash.bulk.noLabels", "No labels yet")}
        disabled={off}
        onPick={(name) => run("label", name)}
      />
      <button
        type="button"
        class="btn btn--sm"
        disabled={off}
        data-testid="dash-bulk-trash"
        onClick={() => run("trash")}
      >
        {t("dash.bulk.trash", "Move to trash")}
      </button>
      <button
        type="button"
        class="btn btn--sm btn--ghost"
        data-testid="dash-bulk-clear"
        onClick={() => {
          clearSelection();
          focusTable();
        }}
      >
        {t("dash.bulk.clear", "Clear selection")}
      </button>
    </div>
  );
}
