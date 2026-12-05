// What a Ctrl/Cmd+clicked link does. A note link opens that note in the app; an outside link opens a new tab with no
// access back to the app. Neither ever navigates the app window, and nothing is fetched.
import { isOpenableUrl } from "@postapad/core";
import { t } from "../i18n";
import { openNote, resolveLink } from "../notes";
import { showToast } from "../shell/toast";
import type { LinkHit } from "./full/full-links";

/** Open `url` (http, https or mailto only) in a new tab. False when it is not an openable address. */
export function openOutside(url: string): boolean {
  if (!isOpenableUrl(url)) return false;
  window.open(url, "_blank", "noopener,noreferrer");
  return true;
}

export function openLink(hit: LinkHit): void {
  if (hit.kind === "url") {
    openOutside(hit.url);
    return;
  }
  const found = resolveLink(hit.target);
  // Only a link that resolves to exactly one note outside the Trash opens; any other says why it did not.
  const key = found.state === "ok" ? found.keys[0] : undefined;
  if (key) {
    void openNote(key).then((rec) => {
      if (!rec) showToast(t("link.missing", "No note matches this link."), undefined, 4000);
    });
    return;
  }
  showToast(
    found.state === "trashed"
      ? t("link.trashed", "That note is in the Trash.")
      : found.state === "ambiguous"
        ? t("link.ambiguous", "More than one note matches this link.")
        : t("link.missing", "No note matches this link."),
    undefined,
    4000,
  );
}
