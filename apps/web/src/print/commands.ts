// File menu: Print… (Ctrl/Cmd+P) and Export with embedded notes.
import { registerCommand, registerMenuItems } from "../commands/registry";
import { t } from "../i18n";
import { selectedEntry } from "../notes";
import { setPrintOpen } from "./state";

export const PRINT_COMMAND = "file.print";

export function registerPrintCommands(): void {
  registerCommand({
    id: PRINT_COMMAND,
    title: () => t("cmd.file.print", "Print…"),
    shortcut: "Mod+P",
    capture: true, // also from the editor and from dialogs: the browser's own print would print the whole app
    run: () => setPrintOpen(true),
    enabled: () => selectedEntry() !== undefined,
  });
  registerMenuItems("file", ["-", PRINT_COMMAND]);
}
