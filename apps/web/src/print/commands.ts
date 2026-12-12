// File menu: Print… (Ctrl/Cmd+P only in note windows) and Export with embedded notes.
import { registerCommand, registerMenuItems } from "../commands/registry";
import { t } from "../i18n";
import { selectedEntry } from "../notes";
import { setPrintOpen } from "./state";

export const PRINT_COMMAND = "file.print";

/** `shortcut`: bind Ctrl/Cmd+P. Only windows without the palette do (there Ctrl+P is quick open). */
export function registerPrintCommands(shortcut = false): void {
  registerCommand({
    id: PRINT_COMMAND,
    title: () => t("cmd.file.print", "Print…"),
    ...(shortcut ? { shortcut: "Mod+P", capture: true } : {}), // capture: the browser would print the whole app
    run: () => setPrintOpen(true),
    enabled: () => selectedEntry() !== undefined,
  });
  registerMenuItems("file", ["-", PRINT_COMMAND]);
}
