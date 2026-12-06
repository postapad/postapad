import { useEffect, useRef } from "preact/hooks";
import { getLang, t, useLang } from "../i18n";
import { applyUpdate, checkForUpdates, closeUpdateDialog, openUpdateDialog } from "./check";
import { getUpdateActions, useUpdateState, type UpdateState } from "./state";
import "./update.css";

/** "Update available" button in the menubar; absent while there is nothing to apply. */
export function UpdateBadge() {
  useLang();
  const s = useUpdateState();
  if (s.phase !== "available" && s.phase !== "applying") return null;
  return (
    <button
      type="button"
      class="update-badge"
      data-testid="update-badge"
      onClick={openUpdateDialog}
    >
      {t("update.badge", "Update available")}
    </button>
  );
}

const actions = () => getUpdateActions() ?? { check: checkForUpdates, apply: applyUpdate };

function statusText(s: UpdateState): string {
  const desktop = s.mode === "desktop";
  switch (s.phase) {
    case "checking":
      return t("update.checking", "Checking for updates…");
    case "unsupported":
      return desktop
        ? t("update.desktopOff", "Update checks are off in this development build.")
        : t("update.unsupported", "Updates are not available in this browser session.");
    case "error":
      return t(
        "update.desktopError",
        "Could not check for updates. Check your connection, or look at the releases page.",
      );
    case "idle":
      return desktop
        ? t("update.desktopIdle", "Not checked yet.")
        : t("update.upToDate", "You're up to date.");
    default:
      return t("update.upToDate", "You're up to date.");
  }
}

/** Modal with the version change and the notes in between. Native <dialog>: focus trap and Esc come with it. */
export function UpdateDialog() {
  useLang();
  const s = useUpdateState();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (s.dialogOpen && !el.open) el.showModal();
    if (!s.dialogOpen && el.open) el.close();
  }, [s.dialogOpen]);

  const lang = getLang();
  const desktop = s.mode === "desktop";
  const available = s.phase === "available" || s.phase === "applying";
  const shown = desktop ? [] : available ? s.notes : s.currentNotes;
  const versions = (v: string) => v || t("update.unknown", "unknown");
  return (
    <dialog
      ref={ref}
      class="dialog"
      data-testid="update-dialog"
      aria-labelledby="update-title"
      onClose={closeUpdateDialog}
    >
      {s.dialogOpen && (
        <div class="dialog-body">
          <h2 id="update-title">{t("update.title", "Update")}</h2>
          <p data-testid="update-versions">
            {desktop
              ? available
                ? t("update.desktopVersions", "Desktop app {current} → {next}", {
                    current: versions(s.current),
                    next: versions(s.next),
                  })
                : t("update.desktopVersion", "Desktop app {current}", {
                    current: versions(s.current),
                  })
              : available
                ? t("update.versions", "Version {current} → {next}", {
                    current: versions(s.current),
                    next: versions(s.next),
                  })
                : t("update.version", "Version {current}", { current: versions(s.current) })}
          </p>
          {!available && (
            <p class="update-state" data-testid="update-status">
              {statusText(s)}
            </p>
          )}
          {shown.length > 0 && (
            <div class="update-notes" data-testid="update-notes">
              <h3>
                {available
                  ? t("update.notes", "What is new")
                  : t("update.notesCurrent", "Release notes of this version")}
              </h3>
              {shown.map((n) => (
                <section key={n.version}>
                  <h4>{n.version}</h4>
                  <p>{lang === "ko" ? n.ko : n.en}</p>
                </section>
              ))}
            </div>
          )}
          {desktop && available && s.desktopNotes !== "" && (
            <div class="update-notes" data-testid="update-notes">
              <h3>{t("update.notes", "What is new")}</h3>
              <p>{s.desktopNotes}</p>
            </div>
          )}
          {available && (
            <p class="dialog-note">
              {desktop
                ? t(
                    "update.desktopHow",
                    "The release page opens in your browser. Download and run the installer there; your notes stay in your vault folder.",
                  )
                : t(
                    "update.flush",
                    "Your notes are saved first. The page then reloads with the new version.",
                  )}
            </p>
          )}
          {desktop && !available && (
            <p class="dialog-note">
              {t(
                "update.desktopPrivacy",
                "Checking asks GitHub for the latest release. Nothing is downloaded or installed by itself.",
              )}
            </p>
          )}
          <div class="dialog-actions">
            <button
              type="button"
              data-testid="update-check"
              disabled={
                s.phase === "checking" || available || (desktop && s.phase === "unsupported")
              }
              onClick={() => void actions().check()}
            >
              {t("cmd.help.checkUpdates", "Check for updates")}
            </button>
            {desktop && s.phase === "error" && (
              <button
                type="button"
                data-testid="update-releases"
                onClick={() => void actions().apply()}
              >
                {t("update.openReleases", "Open releases page")}
              </button>
            )}
            {available ? (
              <>
                <button type="button" onClick={closeUpdateDialog} disabled={s.phase === "applying"}>
                  {t("update.later", "Later")}
                </button>
                {desktop ? (
                  <button
                    type="button"
                    class="btn btn--primary"
                    autofocus
                    data-testid="update-download"
                    onClick={() => void actions().apply()}
                  >
                    {t("update.downloadInstaller", "Download installer")}
                  </button>
                ) : (
                  <button
                    type="button"
                    class="btn btn--primary"
                    autofocus
                    data-testid="update-reload"
                    disabled={s.phase === "applying"}
                    onClick={() => void actions().apply()}
                  >
                    {t("update.reload", "Reload now")}
                  </button>
                )}
              </>
            ) : (
              <button type="button" autofocus onClick={closeUpdateDialog}>
                {t("dialog.close", "Close")}
              </button>
            )}
          </div>
        </div>
      )}
    </dialog>
  );
}
