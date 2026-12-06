import { useEffect, useRef } from "preact/hooks";
import { t, useLang } from "../i18n";
import { closeVaultCheck, reportLines, useCheckState } from "./check-vault";

/** The result of "Check vault": progress while it runs, then "no problems" or the list of findings. */
export function CheckVaultDialog() {
  useLang();
  const s = useCheckState();
  const ref = useRef<HTMLDialogElement>(null);
  const open = s.phase !== "closed";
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
      data-testid="check-dialog"
      aria-labelledby="check-title"
      onClose={closeVaultCheck}
    >
      {open && (
        <div class="dialog-body">
          <h2 id="check-title">{t("desktop.check.title", "Check vault")}</h2>
          {s.phase === "running" && (
            <p role="status" data-testid="check-running">
              {s.total > 0
                ? t("desktop.check.running", "Checking files… {done} of {total}", {
                    done: s.handled,
                    total: s.total,
                  })
                : t("desktop.check.starting", "Checking files…")}
            </p>
          )}
          {s.phase === "failed" && (
            <p role="alert" data-testid="check-failed">
              {t(
                "desktop.check.failed",
                "The check could not run. Your notes on disk are not changed.",
              )}
            </p>
          )}
          {s.phase === "done" && (
            <>
              <p role="status" data-testid="check-summary">
                {s.report.problems.length === 0
                  ? t("desktop.check.clean", "{n} files checked. No problems found.", {
                      n: s.report.checked,
                    })
                  : t("desktop.check.problems", "{n} files checked. {p} problems found.", {
                      n: s.report.checked,
                      p: s.report.problems.length,
                    })}
              </p>
              {s.report.changedDuringCheck && (
                <p>
                  {t(
                    "desktop.check.changed",
                    "The vault changed while it was being checked; run the check again for a settled result.",
                  )}
                </p>
              )}
              {s.report.problems.length > 0 && (
                <ul class="check-list" data-testid="check-list">
                  {reportLines(s.report).map((l, i) => (
                    <li key={i}>
                      <strong>{l.kind}</strong>
                      {l.path !== null && <code> {l.path}</code>} {l.message}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
          <div class="dialog-actions">
            <button type="button" class="btn" data-testid="check-close" onClick={closeVaultCheck}>
              {s.phase === "running"
                ? t("desktop.check.cancel", "Cancel")
                : t("desktop.check.close", "Close")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
