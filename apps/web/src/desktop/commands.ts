import { registerCommand, registerMenuItems } from "../commands/registry";
import { MENU } from "../commands/builtin";
import { t } from "../i18n";
import { selectedId } from "../notes";
import { showToast } from "../shell/toast";
import type { DesktopApi } from "../platform";
import { setVaultDialogOpen } from "./dialog-state";
import { changeVault } from "./vaults";

/** File-menu entries of the desktop app: open a vault folder, show it in the file manager, switch vault. */
export function registerDesktopCommands(api: DesktopApi): void {
  registerCommand({
    id: "file.openVault",
    title: () => t("cmd.file.openVault", "Open vault folder…"),
    run: async () => {
      await changeVault(() => api.vault.choose());
    },
  });
  registerCommand({
    id: "file.reveal",
    title: () =>
      api.os === "windows"
        ? t("cmd.file.revealExplorer", "Reveal in Explorer")
        : t("cmd.file.revealFiles", "Reveal in file manager"),
    run: async () => {
      const id = selectedId();
      try {
        await api.vault.reveal(id ?? undefined);
      } catch (err) {
        console.warn("could not reveal the file", err);
        if (id !== null) {
          try {
            await api.vault.reveal();
            return;
          } catch {
            /* reported below */
          }
        }
        showToast(t("desktop.revealFailed", "The folder could not be shown."), undefined, 4000);
      }
    },
  });
  registerCommand({
    id: "file.switchVault",
    title: () => t("cmd.file.switchVault", "Switch vault"),
    run: () => setVaultDialogOpen(true),
  });
  registerMenuItems(MENU.file, ["-", "file.openVault", "file.switchVault", "file.reveal"]);
}
