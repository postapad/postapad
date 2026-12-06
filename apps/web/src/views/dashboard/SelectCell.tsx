// Checkbox column: a header checkbox (select all rows, indeterminate when some) and one checkbox per row.
import { isComposingKey } from "../../ime-key";
import { useEffect, useRef } from "preact/hooks";
import type { JSX } from "preact";
import { t, useLang } from "../../i18n";
import type { NoteEntry } from "../../notes/model";
import {
  clearSelection,
  headerState,
  pruneSelection,
  selectRangeTo,
  syncShown,
  toggleAllShown,
  toggleSelected,
  useSelection,
} from "./selection";
import "./selection.css";

export function SelectHeader(p: { rows: readonly NoteEntry[] }): JSX.Element | null {
  useLang();
  const sel = useSelection();
  const box = useRef<HTMLInputElement>(null);
  const ids = p.rows.map((r) => r.id);
  syncShown(ids);
  const state = headerState(ids, sel);
  useEffect(() => {
    if (box.current) box.current.indeterminate = state === "some";
  }, [state]);
  useEffect(pruneSelection, [p.rows]);
  return (
    <div
      class="dash-cell dash-head-cell dash-col-select"
      role="columnheader"
      onKeyDown={(e) => {
        if (e.key !== "Escape" || isComposingKey(e) || sel.length === 0) return;
        e.stopPropagation(); // clears the selection; the pane stays open
        clearSelection();
      }}
    >
      <input
        ref={box}
        type="checkbox"
        class="dash-select-input"
        data-testid="dash-select-all"
        aria-label={t("dash.col.selectAll", "Select all")}
        aria-checked={state === "some" ? "mixed" : state === "all"}
        checked={state === "all"}
        disabled={ids.length === 0}
        onChange={() => toggleAllShown()}
      />
    </div>
  );
}

export function SelectCell(p: { entry: NoteEntry; index: number }): JSX.Element | null {
  useLang();
  const sel = useSelection();
  const title = p.entry.untitled ? t("sidebar.untitled", "Untitled") : p.entry.title;
  return (
    <div class="dash-cell dash-col-select" role="cell">
      <input
        type="checkbox"
        class="dash-select-input"
        data-testid="dash-select"
        aria-label={t("dash.row.select", "Select {title}", { title })}
        checked={sel.includes(p.entry.id)}
        onClick={(e) => {
          if (!e.shiftKey) return; // a plain click toggles in onChange
          e.preventDefault();
          selectRangeTo(p.index);
        }}
        onChange={() => toggleSelected(p.entry.id)}
      />
    </div>
  );
}
