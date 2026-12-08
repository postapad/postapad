// The one-line result of a share import ("3 imported · 1 kept as copies").
import { t } from "../../i18n";
import type { ShareImportSummary } from "./import";

export function summaryText(s: ShareImportSummary): string {
  const parts = [t("receive.summary.imported", "{count} imported", { count: s.imported })];
  if (s.keptBoth > 0)
    parts.push(t("receive.summary.keptBoth", "{count} kept as copies", { count: s.keptBoth }));
  if (s.identical > 0)
    parts.push(t("receive.summary.identical", "{count} already here", { count: s.identical }));
  if (s.skipped > 0)
    parts.push(t("receive.summary.skipped", "{count} skipped", { count: s.skipped }));
  if (s.labelsAdded > 0)
    parts.push(t("receive.summary.labels", "{count} labels added", { count: s.labelsAdded }));
  if (s.refused + s.failed > 0)
    parts.push(
      t("receive.summary.problems", "{count} could not be imported", {
        count: s.refused + s.failed,
      }),
    );
  return parts.join(" · ");
}
