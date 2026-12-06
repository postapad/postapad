// "Reveal in Explorer": the page names a note by id only; the desktop shell finds the file and shows it.
import { t } from "../i18n";
import { showToast } from "../shell/toast";
import type { DesktopApi } from "../platform";

/** Menu text for the platform's file manager. */
export function revealTitle(api: Pick<DesktopApi, "os">): string {
  return api.os === "windows"
    ? t("cmd.file.revealExplorer", "Reveal in Explorer")
    : t("cmd.file.revealFiles", "Reveal in file manager");
}

/** Shows the file of note `id` in the file manager; with no id, or when that fails, the vault folder. */
export async function revealNote(api: DesktopApi, id: string | null): Promise<void> {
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
}
