// File menu commands for export and import.
import { FLAGMARK_URL } from "@postapad/core";
import { openOutside } from "../editor/open-link";
import { t } from "../i18n";
import { registerCommand, registerMenuItems, registerSubmenu } from "../commands/registry";
import { canWrite, getNotesState, selectedEntry } from "../notes/store";
import {
  exportAllNotes,
  exportCurrentNote,
  exportCurrentNoteBeamer,
  exportCurrentNoteInline,
} from "./actions";
import { exportFlagmarkReview, exportToApp } from "./interop";
import { openFilePicker, openInteropPicker, setIoState } from "./state";
import type { ImportChoice } from "./sourceFiles";

const fail = (err: unknown): void => {
  console.warn("export failed", err);
  setIoState({ error: t("io.error.export", "Export failed.") });
};

const importCommand = (id: string, title: () => string, choice: ImportChoice): void => {
  registerCommand({
    id,
    title,
    run: () => openInteropPicker(choice),
    enabled: canWrite,
  });
};

export function registerIoCommands(): void {
  importCommand(
    "file.import.obsidianFolder",
    () => t("cmd.file.import.obsidianFolder", "Obsidian vault (folder)…"),
    { app: "obsidian", pick: "folder" },
  );
  importCommand(
    "file.import.obsidianZip",
    () => t("cmd.file.import.obsidianZip", "Obsidian vault (.zip)…"),
    { app: "obsidian", pick: "zip" },
  );
  importCommand("file.import.notion", () => t("cmd.file.import.notion", "Notion export (.zip)…"), {
    app: "notion",
    pick: "zip",
  });
  importCommand(
    "file.import.enex",
    () => t("cmd.file.import.enex", "Evernote or Apple Notes (.enex)…"),
    { app: "enex", pick: "enex" },
  );
  importCommand(
    "file.import.keep",
    () => t("cmd.file.import.keep", "Google Keep Takeout (.zip)…"),
    { app: "keep", pick: "zip" },
  );
  importCommand(
    "file.import.markdownFolder",
    () => t("cmd.file.import.markdownFolder", "Markdown folder…"),
    { app: "markdown", pick: "folder" },
  );
  importCommand(
    "file.import.markdownZip",
    () => t("cmd.file.import.markdownZip", "Markdown folder (.zip)…"),
    { app: "markdown", pick: "zip" },
  );
  importCommand(
    "file.import.flagmark",
    () => t("cmd.file.import.flagmark", "Flagmark review (.md)…"),
    { app: "flagmark", pick: "md" },
  );
  registerCommand({
    id: "file.open.flagmark",
    title: () => t("cmd.file.open.flagmark", "Open Flagmark"),
    run: () => void openOutside(FLAGMARK_URL),
  });
  registerCommand({
    id: "file.export.flagmark",
    title: () => t("cmd.file.export.flagmark", "Flagmark review (.md)"),
    run: () => void exportFlagmarkReview().catch(fail),
    enabled: () => selectedEntry() !== undefined,
  });
  registerCommand({
    id: "file.export.obsidian",
    title: () => t("cmd.file.export.obsidian", "Obsidian vault (.zip)"),
    run: () => void exportToApp("obsidian").catch(fail),
    enabled: () => getNotesState().ready,
  });
  registerCommand({
    id: "file.export.enex",
    title: () => t("cmd.file.export.enex", "Evernote or Apple Notes (.enex)"),
    run: () => void exportToApp("enex").catch(fail),
    enabled: () => getNotesState().ready,
  });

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
  registerSubmenu("file", {
    id: "import",
    title: () => t("menu.file.importFrom", "Import from"),
  });
  registerMenuItems("submenu:import", [
    "file.import.obsidianFolder",
    "file.import.obsidianZip",
    "file.import.notion",
    "file.import.enex",
    "file.import.keep",
    "file.import.markdownFolder",
    "file.import.markdownZip",
    "file.import.flagmark",
    "-",
    "file.open.flagmark",
  ]);
  registerSubmenu("file", { id: "export", title: () => t("menu.file.exportTo", "Export to") });
  registerMenuItems("submenu:export", [
    "file.export.obsidian",
    "file.export.enex",
    "file.export.flagmark",
  ]);
}
