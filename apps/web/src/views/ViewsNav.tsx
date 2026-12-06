import { t, useLang } from "../i18n";
import { runCommand } from "../commands/registry";
import { overdueCount } from "../notes/store";
import { useNotes } from "../notes/useNotes";

/** Sidebar section: entry points of the cross-note views. */
export function ViewsNav() {
  useLang();
  useNotes();
  const overdue = overdueCount();
  const badge = (id: string) =>
    overdue > 0 ? (
      <span
        class="view-badge"
        data-testid={id}
        title={t("views.overdueN", "{n} overdue", { n: overdue })}
      >
        {t("views.overdueN", "{n} overdue", { n: overdue })}
      </span>
    ) : null;
  return (
    <div class="views-nav" role="group" aria-label={t("views.title", "Cross-note views")}>
      <button
        type="button"
        class="view-tab"
        data-testid="open-labels"
        onClick={() => void runCommand("view.labels")}
      >
        {t("views.labels", "Labels")}
      </button>
      <button
        type="button"
        class="view-tab"
        data-testid="open-checkboxes"
        onClick={() => void runCommand("view.checkboxes")}
      >
        {t("views.checkboxes", "Checkboxes")}
      </button>
      <button
        type="button"
        class="view-tab"
        data-testid="open-calendar"
        onClick={() => void runCommand("view.calendar")}
      >
        {t("views.calendar", "Calendar")}
        {badge("overdue-badge-calendar")}
      </button>
      <button
        type="button"
        class="view-tab"
        data-testid="open-due"
        onClick={() => void runCommand("view.due")}
      >
        {t("views.due", "Due")}
        {badge("overdue-badge-due")}
      </button>
      <button
        type="button"
        class="view-tab"
        data-testid="open-graph"
        onClick={() => void runCommand("view.graph")}
      >
        {t("views.graph", "Graph")}
      </button>
      <button
        type="button"
        class="view-tab"
        data-testid="open-split"
        onClick={() => void runCommand("view.split")}
      >
        {t("views.split", "Split")}
      </button>
      <button
        type="button"
        class="view-tab"
        data-testid="open-recent"
        onClick={() => void runCommand("view.recent")}
      >
        {t("views.recent", "Recent")}
      </button>
      <button
        type="button"
        class="view-tab"
        data-testid="open-links"
        onClick={() => void runCommand("view.links")}
      >
        {t("views.links", "Links")}
      </button>
      <button
        type="button"
        class="view-tab"
        data-testid="open-attachments"
        onClick={() => void runCommand("view.attachments")}
      >
        {t("views.attachments", "Attachments")}
      </button>
    </div>
  );
}
