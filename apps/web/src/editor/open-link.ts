// What a Ctrl/Cmd+clicked link does. A note link opens that note in the app; an outside link opens a new tab (in the
// desktop app, the default browser) with no access back to the app. Neither ever navigates the app window, and nothing is fetched.
import { isOpenableUrl } from "@postapad/core";
import { t } from "../i18n";
import { getPlatform } from "../platform";
import {
  canWrite,
  createNoteForTitle,
  groupOfOpenNote,
  openNote,
  resolveLink,
  restoreNote,
} from "../notes";
import { showToast } from "../shell/toast";
import type { LinkHit } from "./full/full-links";
import { followingLink } from "./link-trail";
import { openNoteInWindow } from "../windows/commands";
import { windowsAvailable } from "../windows/registry";

export interface OpenLinkOptions {
  /** Opened from the open note's editor: the note it leaves goes on the trail of links (the breadcrumb). */
  trail?: boolean;
}

/** Open `url` (http, https or mailto only) in a new tab. False when it is not an openable address. */
export function openOutside(url: string): boolean {
  if (!isOpenableUrl(url)) return false;
  void getPlatform().openExternal(url);
  return true;
}

/**
 * Open a note link in its own window (call straight from the click, so the browser allows the pop-up). A link that
 * does not resolve to exactly one note, an outside link, or no window support falls back to the plain open, which
 * says why a link does not open.
 */
export function openLinkInWindow(hit: LinkHit): void {
  if (hit.kind === "note" && windowsAvailable()) {
    const found = resolveLink(hit.target);
    const key = found.state === "ok" ? found.keys[0] : undefined;
    if (key) {
      openNoteInWindow(key);
      return;
    }
  }
  openLink(hit);
}

export function openLink(hit: LinkHit, opts: OpenLinkOptions = {}): void {
  if (hit.kind === "url") {
    openOutside(hit.url);
    return;
  }
  const found = resolveLink(hit.target);
  // Only a link that resolves to exactly one note outside the Trash opens; any other says why it did not.
  const key = found.state === "ok" ? found.keys[0] : undefined;
  if (key) {
    if (opts.trail) followingLink(key);
    void openNote(key).then((rec) => {
      if (!rec) showToast(t("link.missing", "No note matches this link."), undefined, 4000);
    });
    return;
  }
  const trashedKey =
    found.state === "trashed" && found.keys.length === 1 ? found.keys[0] : undefined;
  if (trashedKey !== undefined && canWrite()) {
    // A link to a note in the Trash: restoring it makes the link work again, so offer that (never automatic).
    showToast(
      t("link.trashed", "That note is in the Trash."),
      {
        label: t("link.restoreOpen", "Restore and open"),
        run: () =>
          void restoreNote(trashedKey)
            .then(() => {
              if (opts.trail) followingLink(trashedKey);
              return openNote(trashedKey);
            })
            .then((rec) => {
              if (!rec) showToast(t("link.missing", "No note matches this link."), undefined, 4000);
            })
            .catch((err: unknown) => {
              console.warn("restore from a link failed", err);
              showToast(
                t("link.restoreFailed", "The note could not be restored."),
                undefined,
                4000,
              );
            }),
      },
      8000,
    );
    return;
  }
  if (found.state === "missing" && hit.target.kind === "title") {
    // A red link: offer to make the note (never automatic). The linking note is not changed; the link now resolves.
    const title = hit.target.title;
    if (canWrite()) {
      const group = groupOfOpenNote();
      showToast(
        t("link.noNote", "No note “{title}” yet.", { title }),
        {
          label: t("link.createNote", "Create note"),
          run: () =>
            void createNoteForTitle(title, { group }).catch((err: unknown) => {
              console.warn("creating a note from a link failed", err);
              showToast(t("link.createFailed", "The note could not be created."), undefined, 4000);
            }),
        },
        8000,
      );
    } else showToast(t("link.noNote", "No note “{title}” yet.", { title }), undefined, 4000);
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
