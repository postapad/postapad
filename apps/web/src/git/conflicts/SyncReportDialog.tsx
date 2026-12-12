// The report of the last sync: what was merged, kept or left out, grouped by kind, with the files that were too large
// to store in git, and the unresolved conflicts with a button to resolve each.
import type { SyncReport, SyncReportItem, SyncReportKind } from "@postapad/git-sync";
import { useEffect, useRef, useState } from "preact/hooks";
import { t, useLang } from "../../i18n";
import { sizeText } from "../../revisions/HistoryDialog";
import "../../revisions/history.css";
import "./conflicts.css";
import { getSyncReport, subscribeSyncReport } from "./report-store";
import { onSyncReportRequest } from "./request";
import { UnresolvedConflicts } from "./UnresolvedConflicts";

function heading(kind: SyncReportKind): string {
  switch (kind) {
    case "merged":
      return t("gitreport.kind.merged", "Merged automatically");
    case "conflict-copy":
      return t(
        "gitreport.kind.conflictCopy",
        "Conflicts: your version was kept as a Conflict note",
      );
    case "edit-kept-over-trash":
      return t(
        "gitreport.kind.editOverTrash",
        "Edited here or there, trashed on the other side: the edit was kept",
      );
    case "edit-kept-over-purge":
      return t(
        "gitreport.kind.editOverPurge",
        "Edited on one side, deleted on the other: the edit was kept",
      );
    case "purge-applied":
      return t("gitreport.kind.purgeApplied", "Deleted from the Trash on another device");
    case "trash-applied":
      return t(
        "gitreport.kind.trashApplied",
        "Skills deleted on another device were moved to Deleted skills (restore them in the AI skills dialog)",
      );
    case "purge-skipped-live":
      return t(
        "gitreport.kind.purgeSkipped",
        "Deleted elsewhere but still here: kept and pushed again",
      );
    case "attachment-conflict-copy":
      return t(
        "gitreport.kind.attachmentConflict",
        "Attachment conflicts: your file was kept under a new name",
      );
    case "labels-conflict":
      return t(
        "gitreport.kind.labelsConflict",
        "Labels changed on both sides: the remote labels were kept",
      );
    case "moved-both":
      return t("gitreport.kind.movedBoth", "Moved on both sides: the remote place was used");
    case "duplicate-id":
      return t(
        "gitreport.kind.duplicateId",
        "Two files with the same note id: one is left untouched",
      );
    case "untouched-remote":
      return t(
        "gitreport.kind.untouched",
        "Files in the repository that Postapad does not manage (left as they are)",
      );
    case "large-file-skipped":
      return t("gitreport.kind.largeSkipped", "Files too large to store in git");
    case "large-file-warning":
      return t("gitreport.kind.largeWarning", "Large files (committed, but close to the limit)");
    case "apply-retry":
      return t("gitreport.kind.retry", "Changed while syncing: will be handled by the next Sync");
    case "apply-held":
      return t(
        "gitreport.kind.held",
        "Being edited in another window: the remote change was held back and is applied by the next Sync",
      );
  }
}

function Item({ item }: { item: SyncReportItem }) {
  const name = item.path ?? item.noteId ?? "";
  return (
    <li data-testid="report-item" data-kind={item.kind}>
      <span>{name}</span>
      {item.size !== undefined && (
        <span class="report-size" data-testid="report-size">
          {" "}
          ({sizeText(item.size)})
        </span>
      )}
      {item.kind === "labels-conflict" && item.text !== undefined && (
        <>
          {" "}
          <button
            type="button"
            class="btn btn--ghost btn--sm"
            onClick={() => void navigator.clipboard.writeText(item.text ?? "")}
          >
            {t("gitreport.copyLocal", "Copy local text")}
          </button>
        </>
      )}
    </li>
  );
}

function outcomeText(r: SyncReport): string {
  switch (r.outcome) {
    case "up-to-date":
      return t("gitreport.outcome.upToDate", "Everything was already up to date.");
    case "synced":
      return t("gitreport.outcome.synced", "Synced: {pulled} changes pulled, {pushed} pushed.", {
        pulled: r.pulledCount,
        pushed: r.pushedCount,
      });
    case "remote-moved":
      return t(
        "gitreport.outcome.moved",
        "The repository kept changing, so the sync stopped. Nothing was lost; try again.",
      );
    case "locked":
      return t("gitreport.outcome.locked", "Another window is syncing.");
    case "cancelled":
      return t("gitreport.outcome.cancelled", "The sync was cancelled.");
    case "failed":
      return t("gitreport.outcome.failed", "The sync failed.");
  }
}

export function SyncReportDialog() {
  useLang();
  const [open, setOpen] = useState(false);
  const [, bump] = useState(0);
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    onSyncReportRequest(() => setOpen(true));
    const off = subscribeSyncReport(() => bump((n) => n + 1));
    return () => {
      onSyncReportRequest(null);
      off();
    };
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  const report = getSyncReport();
  const groups = new Map<SyncReportKind, SyncReportItem[]>();
  for (const i of report?.items ?? []) groups.set(i.kind, [...(groups.get(i.kind) ?? []), i]);
  const skipped = groups.has("large-file-skipped");

  return (
    <dialog
      ref={ref}
      class="dialog history-dialog"
      data-testid="report-dialog"
      aria-labelledby="report-title"
      onCancel={(e) => {
        e.preventDefault();
        setOpen(false);
      }}
      onClose={() => setOpen(false)}
    >
      {open && (
        <div class="dialog-body">
          <h2 id="report-title">{t("gitreport.title", "Sync report")}</h2>
          {report ? (
            <p data-testid="report-outcome">{outcomeText(report)}</p>
          ) : (
            <p class="dialog-note" data-testid="report-none">
              {t("gitreport.none", "No sync has run in this window yet.")}
            </p>
          )}
          {report?.error && (
            <p class="history-message history-warn" role="alert" data-testid="report-error">
              {report.error.message}
            </p>
          )}
          {[...groups].map(([kind, items]) => (
            <section key={kind} data-testid={`report-group-${kind}`}>
              <h3>{heading(kind)}</h3>
              <ul class="report-list">
                {items.map((i, n) => (
                  <Item key={n} item={i} />
                ))}
              </ul>
            </section>
          ))}
          {skipped && (
            <p class="dialog-note" data-testid="report-large-note">
              {t(
                "gitreport.largeNote",
                "Large files are not stored in git. They stay on this device. They can be fetched through the relay server; this is planned and not available yet.",
              )}
            </p>
          )}
          <h3>{t("gitreport.conflicts", "Unresolved conflicts")}</h3>
          <UnresolvedConflicts onOpen={() => setOpen(false)} />
          <div class="dialog-actions">
            <button type="button" data-testid="report-close" onClick={() => setOpen(false)}>
              {t("dialog.close", "Close")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
