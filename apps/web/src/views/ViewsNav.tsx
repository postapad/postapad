import { t, useLang } from "../i18n";
import { runCommand } from "../commands/registry";

/** Sidebar section: entry points of the cross-note views. */
export function ViewsNav() {
  useLang();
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
      </button>
      <button
        type="button"
        class="view-tab"
        data-testid="open-due"
        onClick={() => void runCommand("view.due")}
      >
        {t("views.due", "Due")}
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
        data-testid="open-attachments"
        onClick={() => void runCommand("view.attachments")}
      >
        {t("views.attachments", "Attachments")}
      </button>
    </div>
  );
}
