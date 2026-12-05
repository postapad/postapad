// What a clicked link does (full mode). A note link opens that note in the app; an outside link opens a new tab
// with no access back to the app. Neither ever navigates the app window, and nothing is fetched.
import { isOpenableUrl } from "@postapad/core";
import { openNote, resolveLink } from "../notes";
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
  // Only a link that resolves to exactly one note outside the Trash opens; a missing, trashed or ambiguous one
  // does nothing.
  const key = found.state === "ok" ? found.keys[0] : undefined;
  if (key) void openNote(key);
}
