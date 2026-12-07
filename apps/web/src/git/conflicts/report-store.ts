// The last sync report of this window (memory only, like the report itself) and the toasts for conflicts and
// errors. The sync status code publishes each finished report here; the report dialog and the `Conflict:` bars read it.
import type { SyncReport } from "@postapad/git-sync";
import { t } from "../../i18n";
import { showToast } from "../../shell/toast";
import { requestSyncReport } from "./request";

let last: SyncReport | null = null;
const listeners = new Set<() => void>();

export const getSyncReport = (): SyncReport | null => last;
export function subscribeSyncReport(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** Items that need the user: a `Conflict:` note, a conflicting attachment or `labels.json`. */
const NEEDS_LOOK = new Set(["conflict-copy", "attachment-conflict-copy", "labels-conflict"]);

export function publishSyncReport(report: SyncReport): void {
  last = report;
  listeners.forEach((fn) => fn());
  const conflicts = report.items.filter((i) => NEEDS_LOOK.has(i.kind)).length;
  const open = { label: t("gitreport.toast.open", "View report"), run: requestSyncReport };
  if (report.outcome === "failed")
    showToast(t("gitreport.toast.failed", "Sync failed. See the report for details."), open, 9000);
  else if (report.outcome === "remote-moved")
    showToast(
      t("gitreport.toast.moved", "The repository kept changing; nothing was lost. Try Sync again."),
      open,
      9000,
    );
  else if (conflicts > 0)
    showToast(
      t(
        "gitreport.toast.conflicts",
        "Sync found {count} conflicts. Both versions are kept; open the report to decide.",
        { count: conflicts },
      ),
      open,
      9000,
    );
}
