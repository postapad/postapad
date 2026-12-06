// "Set due date…" and friends: the date picker for the line at the caret and for the whole note. They are in the
// Format menu (lines) and the Notes menu (the note), the command palette and, for a clicked chip, the editor.
import { t } from "../i18n";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { getActiveEditor, FORMAT_MENU } from "../editor/commands";
import { NOTES_MENU } from "../notes/commands";
import { canWrite, getEntry, selectedId } from "../notes/store";
import { openDatePicker } from "./picker-store";

const lineOk = (): boolean => {
  const ed = getActiveEditor();
  return !!ed && !ed.isCodeMode() && !ed.isReadOnly();
};
const noteOk = (): boolean => {
  const id = selectedId();
  const entry = id === null ? undefined : getEntry(id);
  return (
    !!getActiveEditor() && !!entry && canWrite() && !entry.readOnly && entry.trashedAt === null
  );
};

export function registerDateCommands(): void {
  registerCommand({
    id: "date.setDue",
    title: () => t("cmd.date.setDue", "Set due date…"),
    enabled: lineOk,
    run: () => {
      const ed = getActiveEditor();
      if (ed) openDatePicker({ scope: "line", kind: "due", pos: ed.getSelection().to, editor: ed });
    },
  });
  registerCommand({
    id: "date.setStart",
    title: () => t("cmd.date.setStart", "Set start date…"),
    enabled: lineOk,
    run: () => {
      const ed = getActiveEditor();
      if (ed)
        openDatePicker({ scope: "line", kind: "start", pos: ed.getSelection().to, editor: ed });
    },
  });
  registerCommand({
    id: "date.setNoteDue",
    title: () => t("cmd.date.setNoteDue", "Set due date of this note…"),
    enabled: noteOk,
    run: () => openDatePicker({ scope: "note", kind: "due" }),
  });
  registerCommand({
    id: "date.setNoteStart",
    title: () => t("cmd.date.setNoteStart", "Set start date of this note…"),
    enabled: noteOk,
    run: () => openDatePicker({ scope: "note", kind: "start" }),
  });
  registerMenuItems(FORMAT_MENU, ["-", "date.setDue", "date.setStart"]);
  registerMenuItems(NOTES_MENU, ["-", "date.setNoteDue", "date.setNoteStart"]);
}
