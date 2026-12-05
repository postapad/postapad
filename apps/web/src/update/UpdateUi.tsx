import { useEffect, useRef } from "preact/hooks";
import { getLang, t, useLang } from "../i18n";
import { applyUpdate, closeUpdateDialog, openUpdateDialog } from "./check";
import { useUpdateState } from "./state";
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
  const available = s.phase === "available" || s.phase === "applying";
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
          {available ? (
            <>
              <p data-testid="update-versions">
                {t("update.versions", "Version {current} → {next}", {
                  current: versions(s.current),
                  next: versions(s.next),
                })}
              </p>
              {s.notes.length > 0 && (
                <div class="update-notes" data-testid="update-notes">
                  <h3>{t("update.notes", "What is new")}</h3>
                  {s.notes.map((n) => (
                    <section key={n.version}>
                      <h4>{n.version}</h4>
                      <p>{lang === "ko" ? n.ko : n.en}</p>
                    </section>
                  ))}
                </div>
              )}
              <p class="dialog-note">
                {t(
                  "update.flush",
                  "Your notes are saved first. The page then reloads with the new version.",
                )}
              </p>
            </>
          ) : (
            <p data-testid="update-status">
              {s.phase === "checking"
                ? t("update.checking", "Checking for updates…")
                : s.phase === "unsupported"
                  ? t("update.unsupported", "Updates are not available in this browser session.")
                  : t("update.current", "You are on the latest version ({current}).", {
                      current: versions(s.current),
                    })}
            </p>
          )}
          <div class="dialog-actions">
            {available ? (
              <>
                <button type="button" onClick={closeUpdateDialog} disabled={s.phase === "applying"}>
                  {t("update.later", "Later")}
                </button>
                <button
                  type="button"
                  class="btn btn--primary"
                  autofocus
                  data-testid="update-reload"
                  disabled={s.phase === "applying"}
                  onClick={() => void applyUpdate()}
                >
                  {t("update.reload", "Reload now")}
                </button>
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
