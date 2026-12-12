// One table row: pin star, name with the group path below, label chips, (edits seam), updated.
import { t, getLang } from "../../i18n";
import { Icon } from "../../icons/Icon";
import { getLabelDefs } from "../../labels/store";
import { dashboardLabels } from "./labels";
import { canWrite, setPinned } from "../../notes/store";
import type { NoteEntry } from "../../notes/model";
import { showNoteInEditor } from "../../sidebar/showNote";
import { EditsCell } from "./EditsCell";
import { SelectCell } from "./SelectCell";
import { fullDateTime, relativeTime } from "./format";
import { setCursor } from "./state";

const MAX_CHIPS = 2;

/** Opens the note and returns to the editor (the dashboard keeps its state for the next open). */
export function openFromDashboard(id: string): void {
  showNoteInEditor(id); // closes the dashboard and any other overlay, and brings a sidebar-only main window back
}

const CONTROLS = 'button, input, select, textarea, a, label, [contenteditable], [role="button"]';

/** Double-click anywhere on a row or card opens the note, except on a control (checkbox, pin, inline edit). */
export function openOnDoubleClick(id: string): (ev: MouseEvent) => void {
  return (ev) => {
    if (ev.target instanceof Element && ev.target.closest(CONTROLS)) return;
    openFromDashboard(id);
  };
}

function LabelChips({ entry }: { entry: NoteEntry }) {
  const labels = dashboardLabels(entry);
  if (!labels || labels.length === 0) return null;
  const defs = getLabelDefs();
  const shown = labels.slice(0, MAX_CHIPS);
  const more = labels.length - shown.length;
  return (
    <span class="dash-chips">
      {shown.map((name) => {
        const def = defs.find((d) => d.name === name);
        return (
          <span key={name} class={`dash-chip label-swatch-${def?.color ?? "gray"}`}>
            <span class="dash-chip-dot" aria-hidden="true" />
            <span class="dash-chip-name">{name}</span>
          </span>
        );
      })}
      {more > 0 && (
        <span class="dash-chip-more">{t("dash.labels.more", "+{count}", { count: more })}</span>
      )}
    </span>
  );
}

interface RowProps {
  entry: NoteEntry;
  index: number;
  top: number;
  height: number;
  cursor: boolean;
}

export function Row({ entry: e, index, top, height, cursor }: RowProps) {
  const title = e.untitled ? t("sidebar.untitled", "Untitled") : e.title;
  const lang = getLang();
  const disabled = e.readOnly || !canWrite();
  return (
    <div
      class="dash-row"
      role="row"
      aria-rowindex={index + 2}
      data-testid="dash-row"
      data-id={e.id}
      data-cursor={cursor ? "true" : "false"}
      style={{ top: `${top}px`, height: `${height}px` }}
      onPointerDown={() => setCursor(index)}
      onDblClick={openOnDoubleClick(e.id)}
    >
      <SelectCell entry={e} index={index} />
      <div class="dash-cell dash-col-pin" role="cell">
        <button
          type="button"
          class="dash-pin"
          data-pinned={e.pinned ? "true" : "false"}
          aria-pressed={e.pinned}
          disabled={disabled}
          data-testid="dash-pin"
          aria-label={
            e.pinned
              ? t("dash.row.unpin", "Unpin {title}", { title })
              : t("dash.row.pin", "Pin {title}", { title })
          }
          onClick={() => void setPinned(e.id, !e.pinned)}
        >
          <Icon name="pin" size="sm" />
        </button>
      </div>
      <div class="dash-cell dash-col-name" role="cell">
        <button
          type="button"
          class="dash-name"
          data-testid="dash-open"
          onClick={() => openFromDashboard(e.id)}
        >
          {title}
        </button>
        {e.group !== "" && <span class="dash-path">{e.group}</span>}
      </div>
      <div class="dash-cell dash-col-labels" role="cell">
        <LabelChips entry={e} />
      </div>
      <EditsCell entry={e} />
      <div class="dash-cell dash-col-updated" role="cell" title={fullDateTime(e.modified, lang)}>
        {relativeTime(e.modified, lang)}
      </div>
    </div>
  );
}
