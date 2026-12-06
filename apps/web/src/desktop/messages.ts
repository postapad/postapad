import { t } from "../i18n";
import type { DesktopStatus } from "./status";

export interface BannerMessage {
  /** Stable name for tests and styling. */
  kind: "engine-down" | "engine-dead" | "vault-missing" | "vault-read-only" | "watcher";
  text: string;
}

/** What the user must know about the storage engine and the folder, most serious first. Empty when all is well. */
export function bannerMessages(s: DesktopStatus): BannerMessage[] {
  const out: BannerMessage[] = [];
  if (s.engine === "dead")
    out.push({
      kind: "engine-dead",
      text: t(
        "desktop.banner.dead",
        "The storage engine stopped and could not be restarted. Your notes on disk are safe; restart the app to continue.",
      ),
    });
  if (s.engine === "down")
    out.push({
      kind: "engine-down",
      text: t(
        "desktop.banner.restarting",
        "The storage engine stopped and is starting again. Your notes on disk are safe; saving continues when it is back.",
      ),
    });
  if (s.vault === "missing")
    out.push({
      kind: "vault-missing",
      text: t(
        "desktop.banner.missing",
        "The vault folder cannot be found. Check that it is still there.",
      ),
    });
  else if (s.vault === "read-only")
    out.push({
      kind: "vault-read-only",
      text: t("desktop.banner.readOnly", "This vault folder is read-only: notes cannot be saved."),
    });
  if (s.watcher !== "ok" && s.engine === "up")
    out.push({
      kind: "watcher",
      text: t(
        "desktop.banner.watcher",
        "Changes made by other programs may not show up until you reopen the vault.",
      ),
    });
  return out;
}
