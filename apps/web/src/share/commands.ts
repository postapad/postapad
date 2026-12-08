// File > Share… and File > Receive from devices…: open the share dialog and the receive dialog.
import { t } from "../i18n";
import { shellAllowsCamera } from "../platform/shell-features";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { getNotesState } from "../notes/store";
import { openReceive } from "./receive/ui-state";
import { requestShare } from "./request";

export function registerShareCommands(): void {
  registerCommand({
    id: "share.open",
    title: () => t("cmd.share.open", "Share notes…"),
    description: () =>
      t(
        "cmd.share.open.desc",
        "Save notes as a file or an encrypted file, or send them to a paired device",
      ),
    run: () => requestShare({ opener: document.activeElement as HTMLElement | null }),
    enabled: () => getNotesState().ready,
  });
  registerCommand({
    id: "share.receive",
    title: () => t("cmd.share.receive", "Receive from devices…"),
    description: () =>
      t(
        "cmd.share.receive.desc",
        "Let your paired devices send notes to this one while the window is open",
      ),
    run: () => openReceive(),
    enabled: () => getNotesState().ready,
  });
  registerCommand({
    id: "share.scan",
    title: () => t("cmd.share.scan", "Scan QR codes…"),
    description: () =>
      t("cmd.share.scan.desc", "Receive notes that another device shows as animated QR codes"),
    run: () => openReceive({ scan: true }),
    enabled: () => getNotesState().ready && shellAllowsCamera(),
  });
  registerMenuItems("file", ["share.open", "share.receive", "share.scan"]);
}
