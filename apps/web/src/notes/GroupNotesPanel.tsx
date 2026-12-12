// "Notes in this group": shown under the editor while the open note is a group's overview page. The note's own
// text is the description; this lists the group's other notes. Rows are text nodes; a click opens the note.
import { useState } from "preact/hooks";
import { notesInGroup, groupLeaf } from "@postapad/core";
import { t, useLang } from "../i18n";
import { allEntries, getEntry, openNote } from "./store";
import { formatModified } from "./model";
import { overviewInfo } from "./overview";
import { useNotes } from "./useNotes";
import "./group-notes.css";

export function GroupNotesPanel() {
  useLang();
  const state = useNotes();
  const [subgroups, setSubgroups] = useState(false);
  const info = overviewInfo(state.selectedId);
  if (!info || state.selectedId === null) return null;
  const rows = notesInGroup(
    allEntries().filter((e) => e.trashedAt === null && !e.archived),
    info.group,
    state.selectedId,
    subgroups,
  ).sort((a, b) => b.modified - a.modified);
  const now = Date.now();
  const other = info.used ? null : getEntry(info.usedId);
  return (
    <section
      class="group-notes"
      data-testid="group-notes"
      aria-label={t("groupNotes.title", "Notes in this group")}
    >
      <div class="group-notes-head">
        <h2 class="group-notes-title">{t("groupNotes.title", "Notes in this group")}</h2>
        <span class="group-notes-count" data-testid="group-notes-count">
          {rows.length}
        </span>
        <label class="group-notes-sub">
          <input
            type="checkbox"
            data-testid="group-notes-sub"
            checked={subgroups}
            onChange={(e) => setSubgroups(e.currentTarget.checked)}
          />
          {t("groupNotes.subgroups", "Include subgroups")}
        </label>
      </div>
      {!info.used && (
        <p class="group-notes-notice" data-testid="group-notes-notice">
          {t(
            "groupNotes.also",
            "This group already uses another note as its overview ({title}); this note is also marked as an overview.",
            { title: other?.title ?? "" },
          )}
        </p>
      )}
      {rows.length === 0 ? (
        <p class="group-notes-empty" data-testid="group-notes-empty">
          {t("groupNotes.empty", "No other notes in this group yet.")}
        </p>
      ) : (
        <ul class="group-notes-list" data-testid="group-notes-list">
          {rows.map((e) => (
            <li key={e.id}>
              <button
                type="button"
                class="group-notes-row"
                data-testid="group-notes-row"
                onClick={() => void openNote(e.id)}
              >
                <span class="group-notes-name">
                  {e.untitled ? t("sidebar.untitled", "Untitled") : e.title}
                </span>
                {subgroups && e.group !== info.group && (
                  <span class="group-notes-where">{groupLeaf(e.group)}</span>
                )}
                <span class="group-notes-when">{formatModified(e.modified, now)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
