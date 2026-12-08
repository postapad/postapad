import { registerCommand, registerMenuItems } from "../commands/registry";
import { MENU } from "../commands/builtin";
import { t } from "../i18n";
import { selectedId } from "../notes";
import type { DesktopApi } from "../platform";
import { setVaultDialogOpen } from "./dialog-state";
import { WINDOW_MENU } from "../windows/commands";
import { revealNote, revealTitle } from "./reveal";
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
    title: () => revealTitle(api),
    run: () => revealNote(api, selectedId()),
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
      // Ask the window, not the last answer: the previous toggle may still be on its way back, and toggling from a
      // stale local value would repeat it instead of undoing it. Requests to the shell are answered in order.
      onTop = await api.window.setAlwaysOnTop(!(await api.window.isAlwaysOnTop()));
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
