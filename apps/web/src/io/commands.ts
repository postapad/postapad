// File menu commands for export and import.
import { t } from "../i18n";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { canWrite, getNotesState, selectedEntry } from "../notes/store";
import {
  exportAllNotes,
  exportCurrentNote,
  exportCurrentNoteBeamer,
  exportCurrentNoteInline,
} from "./actions";
import { openFilePicker, setIoState } from "./state";

const fail = (err: unknown): void => {
  console.warn("export failed", err);
  setIoState({ error: t("io.error.export", "Export failed.") });
};

export function registerIoCommands(): void {
  registerCommand({
    id: "file.exportNote",
    title: () => t("cmd.file.exportNote", "Export note (.md)"),
    run: () => void exportCurrentNote().catch(fail),
    enabled: () => selectedEntry() !== undefined,
  });
  registerCommand({
    id: "file.exportNoteInline",
    title: () => t("cmd.file.exportNoteInline", "Export with embedded notes written out (.md)"),
    run: () => void exportCurrentNoteInline().catch(fail),
    enabled: () => selectedEntry() !== undefined,
  });
  registerCommand({
    id: "file.exportNoteBeamer",
    title: () => t("cmd.file.exportNoteBeamer", "Export as Beamer (.tex)"),
    run: () => void exportCurrentNoteBeamer().catch(fail),
    enabled: () => selectedEntry() !== undefined,
  });
  registerCommand({
    id: "file.exportAll",
    title: () => t("cmd.file.exportAll", "Export all notes (.zip)"),
    run: () => void exportAllNotes().catch(fail),
    enabled: () => getNotesState().ready,
  });
  registerCommand({
    id: "file.import",
    title: () => t("cmd.file.import", "Import notes (.md, .txt)"),
    run: () => openFilePicker(),
    enabled: canWrite,
  });
  registerMenuItems("file", [
    "-",
    "file.import",
    "file.exportNote",
    "file.exportNoteInline",
    "file.exportNoteBeamer",
    "file.exportAll",
  ]);
}
