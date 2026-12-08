// Notices above the editor: why it is read-only, save problems, conflicts, startup recovery.
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { ChatLinkChip } from "../ai/chat/ChatLinkChip";
import { dismissRecovery, getSession, subscribeSession } from "../notes/session";
import { postWindows } from "../windows/channel";
import { getActivePolicy, subscribeActivePolicy } from "../collab/policy-client";
import { PolicyBanners } from "../collab/policy-ui";
import {
  getBindingStatus,
  subscribeBinding,
  takeOverShown,
  type BindingStatus,
  type NoteBinding,
} from "./binding";

/** Why the last take over did not happen, in words (never a half-done take over). */
export function takeoverMessage(reason: NonNullable<BindingStatus["takeoverFailed"]>): string {
  switch (reason) {
    case "busy":
      return t(
        "editor.takeover.busy",
        "Couldn't take over editing right now: the other window is saving. Try again in a moment.",
      );
    case "failed":
      return t(
        "editor.takeover.failed",
        "Couldn't take over editing right now: the other window could not save its text. Try again in a moment.",
      );
    case "race":
      return t(
        "editor.takeover.race",
        "Couldn't take over editing: another window got there first. Try again.",
      );
    case "declined":
      return t("editor.takeover.declined", "The other window declined to hand over editing.");
    case "load":
      return t(
        "editor.takeover.load",
        "Couldn't load the latest saved text, so editing was not taken over. Try again.",
      );
    default:
      return t(
        "editor.takeover.unavailable",
        "Couldn't take over editing right now. Try again in a moment.",
      );
  }
}

function useExternal<T>(get: () => T, subscribe: (fn: () => void) => () => void): T {
  const [, bump] = useState(0);
  useEffect(() => {
    const off = subscribe(() => bump((n) => n + 1));
    bump((n) => n + 1); // a change between the first render and this subscription
    return off;
  }, []);
  return get();
}

export function EditorBanners({ binding }: { binding: NoteBinding | null }) {
  useLang();
  const st = useExternal(getBindingStatus, subscribeBinding);
  const session = useExternal(getSession, subscribeSession);
  const policy = useExternal(getActivePolicy, subscribeActivePolicy);
  const out: preact.VNode[] = [];

  if (session.volatile)
    out.push(
      <p
        key="volatile"
        class="editor-banner editor-banner--warn"
        role="alert"
        data-testid="banner-volatile"
      >
        {t(
          "editor.volatile",
          "This browser does not allow local storage here. Notes are kept only until you close this tab.",
        )}
      </p>,
    );
  if (session.storageFull)
    out.push(
      <p
        key="full"
        class="editor-banner editor-banner--warn"
        role="alert"
        data-testid="banner-storage-full"
      >
        {t(
          "editor.storageFull",
          "Storage is full: your notes are safe but cannot be opened right now. Free some space on this device, then reload. Nothing can be changed until then.",
        )}
      </p>,
    );
  if (session.upgradeBlocked)
    out.push(
      <p
        key="blocked"
        class="editor-banner editor-banner--warn"
        role="status"
        data-testid="banner-upgrade-blocked"
      >
        {t(
          "editor.upgradeBlocked",
          "Close other Postapad tabs to finish the update. Your notes will open as soon as they are closed.",
        )}
      </p>,
    );
  if (session.needsReload)
    out.push(
      <p
        key="reload"
        class="editor-banner editor-banner--warn"
        role="alert"
        data-testid="banner-reload"
      >
        {t(
          "editor.needsReload",
          "Postapad was updated in another tab. Reload this page to continue.",
        )}
      </p>,
    );
  if (session.recovery) {
    const r = session.recovery;
    out.push(
      <p key="recovery" class="editor-banner" role="status" data-testid="banner-recovery">
        {r.failed > 0
          ? t(
              "editor.recoveryFailed",
              "Some unsaved text from the last session could not be restored yet. It is kept and will be tried again.",
            )
          : t(
              "editor.recovered",
              "Unsaved text from the last session was recovered: {restored} restored, {copies} saved as new notes.",
              { restored: r.restored, copies: r.copies },
            )}{" "}
        <button type="button" class="btn btn--ghost btn--sm" onClick={dismissRecovery}>
          {t("editor.dismiss", "Dismiss")}
        </button>
      </p>,
    );
  }
  if ((st.readOnly === "other-window" || st.readOnly === "moved") && st.id !== null) {
    const noteId = st.id;
    out.push(
      <p key="window" class="editor-banner" role="status" data-testid="banner-other-window">
        {st.readOnly === "moved"
          ? t("editor.moved", "Editing moved to another window.")
          : t("editor.otherWindow", "This note is being edited in another window.")}{" "}
        <button
          type="button"
          class="btn btn--ghost btn--sm"
          data-testid="banner-take-over"
          onClick={() => void takeOverShown()}
        >
          {t("editor.takeOver", "Take over editing")}
        </button>{" "}
        {st.readOnly === "other-window" && (
          <button
            type="button"
            class="btn btn--ghost btn--sm"
            data-testid="banner-show-window"
            onClick={() => postWindows({ type: "focus", noteId })}
          >
            {t("editor.showWindow", "Show that window")}
          </button>
        )}
      </p>,
    );
  }
  if (st.takeoverFailed !== null && st.readOnly !== null) {
    out.push(
      <p
        key="takeover-failed"
        class="editor-banner editor-banner--warn"
        role="alert"
        data-testid="banner-takeover-failed"
      >
        {takeoverMessage(st.takeoverFailed)}{" "}
        <button
          type="button"
          class="btn btn--ghost btn--sm"
          data-testid="banner-takeover-retry"
          onClick={() => void takeOverShown()}
        >
          {t("editor.takeOver.retry", "Retry")}
        </button>
      </p>,
    );
  }
  if (st.readOnly === "trashed")
    out.push(
      <p key="trashed" class="editor-banner" role="status" data-testid="banner-trashed">
        {t("editor.trashed", "This note is in the Trash and cannot be edited. Restore it to edit.")}
      </p>,
    );
  else if (st.readOnly === "format")
    out.push(
      <p key="format" class="editor-banner" role="status" data-testid="banner-format">
        {t(
          "editor.formatReadOnly",
          "This note cannot be edited here (it was written by a newer version or is not valid text).",
        )}
      </p>,
    );
  if (st.saveFailed)
    out.push(
      <p
        key="fail"
        class="editor-banner editor-banner--warn"
        role="alert"
        data-testid="banner-save-failed"
      >
        {t(
          "editor.saveFailed",
          "Your latest changes could not be saved yet. They are kept and will be saved when possible.",
        )}
      </p>,
    );
  if (st.copiedAs)
    out.push(
      <p key="copied" class="editor-banner" role="status" data-testid="banner-copied">
        {t(
          "editor.copiedAfterTrash",
          "This note was moved to the Trash elsewhere. Your latest text was saved as a new note.",
        )}
      </p>,
    );
  if (st.missing === "notice")
    out.push(
      <div
        key="missing"
        class="editor-banner editor-banner--warn"
        role="alert"
        data-testid="banner-missing"
      >
        <p>
          {t(
            "editor.missing",
            "This note was deleted permanently elsewhere, so it can no longer be saved here. Your text is kept. You can save it as a new note.",
          )}
        </p>
        <div class="editor-banner-actions">
          <button
            type="button"
            class="btn btn--sm"
            data-testid="missing-save-as-note"
            disabled={!session.writable}
            onClick={() => void binding?.saveMissingAsNote()}
          >
            {t("editor.missing.save", "Save as a new note")}
          </button>
        </div>
        {st.resolveFailed && (
          <p data-testid="missing-failed">
            {t(
              "editor.missing.failed",
              "The text could not be saved as a note. It is still kept here.",
            )}
          </p>
        )}
      </div>,
    );
  else if (st.missing === "saved")
    out.push(
      <p key="missing-saved" class="editor-banner" role="status" data-testid="banner-missing-saved">
        {t("editor.missing.saved", "Your text was saved as a new note.")}
      </p>,
    );
  if (st.conflict)
    out.push(
      <div
        key="conflict"
        class="editor-banner editor-banner--warn"
        role="alert"
        data-testid="banner-conflict"
      >
        <p>
          {t(
            "editor.conflict",
            "This note was changed somewhere else while you were editing. Choose which version stays here; the other one is saved as a new note, so nothing is lost.",
          )}
        </p>
        <div class="editor-banner-actions">
          <button
            type="button"
            class="btn btn--sm"
            data-testid="conflict-keep-mine"
            onClick={() => void binding?.resolveConflict("mine")}
          >
            {t("editor.conflict.keepMine", "Keep my version")}
          </button>
          <button
            type="button"
            class="btn btn--sm"
            data-testid="conflict-load-theirs"
            onClick={() => void binding?.resolveConflict("theirs")}
          >
            {t("editor.conflict.loadTheirs", "Load the other version")}
          </button>
        </div>
        {st.resolveFailed && (
          <p data-testid="conflict-failed">
            {t(
              "editor.conflict.failed",
              "The other version could not be saved as a note. Nothing was changed.",
            )}
          </p>
        )}
      </div>,
    );
  if (policy) out.push(<PolicyBanners key="policy" client={policy} />);
  return (
    <>
      {out.length ? <div class="editor-banners">{out}</div> : null}
      <ChatLinkChip />
    </>
  );
}
