import { registerCommand, registerMenuItems } from "../commands/registry";
import { MENU } from "../commands/builtin";
import { t } from "../i18n";
import { selectedId } from "../notes";
import { showToast } from "../shell/toast";
import type { DesktopApi } from "../platform";
import { setVaultDialogOpen } from "./dialog-state";
import { WINDOW_MENU } from "../windows/commands";
import { runVaultCheck } from "./check-vault";
import { changeVault } from "./vaults";
import { openLicenses } from "./licenses-state";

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
  registerCommand({
    id: "file.checkVault",
    title: () => t("cmd.file.checkVault", "Check vault…"),
    description: () =>
      t("cmd.file.checkVault.hint", "Read every note file and list anything that looks wrong"),
    run: () => runVaultCheck(),
  });
  registerCommand({
    id: "help.licenses",
    title: () => t("cmd.help.licenses", "Open-source licences…"),
    run: () => void openLicenses(),
  });
  let onTop = false;
  api.window.isAlwaysOnTop().then(
    (v) => (onTop = v),
    () => undefined,
  );
  registerCommand({
    id: "window.keepOnTop",
    title: () => t("cmd.window.keepOnTop", "Keep window on top"),
    checked: () => onTop,
    run: async () => {
      onTop = await api.window.setAlwaysOnTop(!onTop);
    },
  });
  registerMenuItems(MENU.file, [
    "-",
    "file.openVault",
    "file.switchVault",
    "file.reveal",
    "file.checkVault",
  ]);
  registerMenuItems(MENU.help, ["help.licenses"]);
  registerMenuItems(WINDOW_MENU, ["window.keepOnTop"]);
}
