// History commands in the shared registry (Notes menu, palette). They act on the selected note.
import { t } from "../i18n";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { NOTES_MENU } from "../notes/commands";
import { selectedEntry } from "../notes/store";
import { showToast } from "../shell/toast";
import { copyReceipt, ledgerSupported } from "./ledger-check";
import { requestHistory } from "./request";
import { canChangeHistory, revisionBackend, snapshotNow } from "./state";

export function registerRevisionCommands(): void {
  registerCommand({
    id: "note.history",
    title: () => t("cmd.note.history", "Note history..."),
    enabled: () => revisionBackend() !== null && selectedEntry() !== undefined,
    run: () => {
      const e = selectedEntry();
      if (e) requestHistory({ id: e.id, opener: document.activeElement as HTMLElement | null });
    },
  });
  registerCommand({
    id: "note.snapshot",
    title: () => t("cmd.note.snapshot", "Save snapshot of note"),
    enabled: () => {
      const e = selectedEntry();
      return canChangeHistory() && e?.trashedAt === null;
    },
    run: async () => {
      const e = selectedEntry();
      if (e) await snapshotNow(e.id);
    },
  });
  registerCommand({
    id: "history.verify",
    title: () => t("cmd.history.verify", "Verify history..."),
    enabled: ledgerSupported,
    run: () => requestHistory({ id: null, opener: document.activeElement as HTMLElement | null }),
  });
  registerCommand({
    id: "history.copyReceipt",
    title: () => t("cmd.history.copyReceipt", "Copy history receipt"),
    enabled: ledgerSupported,
    run: async () => {
      const r = await copyReceipt();
      showToast(
        r === "copied"
          ? t(
              "history.ledger.copiedShort",
              "Receipt copied. Keep it somewhere outside this device.",
            )
          : r === "none"
            ? t("history.ledger.noReceipt", "There is no record to copy a receipt of yet.")
            : t("history.ledger.copyFailed", "The receipt could not be copied."),
      );
    },
  });
  registerMenuItems(NOTES_MENU, [
    "-",
    "note.history",
    "note.snapshot",
    "history.verify",
    "history.copyReceipt",
  ]);
}
