import { useEffect, useRef } from "preact/hooks";
import { t, useLang } from "../i18n";
import { closeLicenses, useLicenses } from "./licenses-state";

/** Licence notices of the Rust crates inside the desktop app (the web part's notices are separate). */
export function LicensesDialog() {
  useLang();
  const v = useLicenses();
  const ref = useRef<HTMLDialogElement>(null);
  const open = v.phase !== "closed";
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      class="dialog"
      data-testid="licenses-dialog"
      aria-labelledby="licenses-title"
      onClose={closeLicenses}
    >
      {open && (
        <div class="dialog-body">
          <h2 id="licenses-title">{t("desktop.licenses.title", "Open-source licences")}</h2>
          <p>
            {t(
              "desktop.licenses.intro",
              "The program parts of the desktop app (the Rust crates inside the sidecar), the bundled Pretendard font, and their licences.",
            )}
          </p>
          {v.phase === "loading" && (
            <p role="status">{t("desktop.licenses.loading", "Loading…")}</p>
          )}
          {v.phase === "failed" && (
            <p role="alert">
              {t("desktop.licenses.failed", "The licence notices could not be loaded.")}
            </p>
          )}
          {v.phase === "ready" && (
            <pre class="licenses-text" data-testid="licenses-text" tabIndex={0}>
              {v.text}
            </pre>
          )}
          <div class="dialog-actions">
            <button type="button" class="btn" data-testid="licenses-close" onClick={closeLicenses}>
              {t("desktop.licenses.close", "Close")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
