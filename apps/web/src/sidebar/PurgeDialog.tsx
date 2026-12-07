// Confirmation for deleting trashed notes for good ("Delete permanently" on a note, "Empty trash").
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { PurgeStopped, purgeTrashedNotes } from "../notes/store";
import { showToast } from "../shell/toast";
import { onPurgeRequest, type PurgeRequest } from "./purgeRequest";
import "./sidebar.css";

export function purgeText(count: number, hidden = 0): string {
  if (hidden > 0)
    return count === 1
      ? t(
          "trash.purge.textOneHidden",
          "The 1 note in the Trash will be deleted permanently, with its attachments, although the filter hides it. This cannot be undone.",
        )
      : t(
          "trash.purge.textAllHidden",
          "All {count} notes in the Trash will be deleted permanently, with their attachments, including {hidden} the filter hides. This cannot be undone.",
          { count, hidden },
        );
  return count === 1
    ? t(
        "trash.purge.textOne",
        "1 note will be deleted permanently, with its attachments. This cannot be undone.",
      )
    : t(
        "trash.purge.textMany",
        "{count} notes will be deleted permanently, with their attachments. This cannot be undone.",
        { count },
      );
}

export function PurgeDialog() {
  useLang();
  const [req, setReq] = useState<PurgeRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const shown = useRef<PurgeRequest | null>(null);
  if (req) shown.current = req;
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    onPurgeRequest(setReq);
    return () => onPurgeRequest(null);
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (req && !el.open) el.showModal();
    if (!req && el.open) el.close();
  }, [req]);

  const close = () => {
    const opener = req?.opener;
    setReq(null);
    opener?.focus();
  };
  const confirm = () => {
    if (!req || busy) return;
    setBusy(true);
    purgeTrashedNotes(req.ids).then(
      (n) => {
        setBusy(false);
        close();
        showToast(
          n === 1
            ? t("toast.purged.one", "1 note deleted permanently")
            : t("toast.purged.many", "{count} notes deleted permanently", { count: n }),
        );
      },
      (err: unknown) => {
        console.warn("could not delete the notes", err);
        setBusy(false);
        close();
        const n = err instanceof PurgeStopped ? err.deleted : 0;
        showToast(
          n === 0
            ? t("toast.purge.failed", "The notes could not be deleted.")
            : n === 1
              ? t(
                  "toast.purge.partialOne",
                  "1 note deleted permanently; the others could not be deleted.",
                )
              : t(
                  "toast.purge.partialMany",
                  "{count} notes deleted permanently; the others could not be deleted.",
                  { count: n },
                ),
        );
      },
    );
  };
  const r = shown.current;
  return (
    <dialog
      ref={ref}
      class="dialog"
      data-testid="purge-dialog"
      data-backdrop="guard"
      aria-labelledby="purge-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      {r && (
        <div class="dialog-body">
          <h2 id="purge-title">
            {r.ids.length === 1
              ? t("trash.purge.titleOne", "Delete this note permanently?")
              : t("trash.purge.titleMany", "Delete {count} notes permanently?", {
                  count: r.ids.length,
                })}
          </h2>
          <p data-testid="purge-text">{purgeText(r.ids.length, r.hidden ?? 0)}</p>
          <div class="dialog-actions group-dialog-actions">
            <button type="button" autofocus data-testid="purge-cancel" onClick={close}>
              {t("dialog.cancel", "Cancel")}
            </button>
            <button type="button" data-testid="purge-confirm" disabled={busy} onClick={confirm}>
              {t("trash.purge.confirm", "Delete permanently")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
