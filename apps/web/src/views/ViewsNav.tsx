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
    </div>
  );
}
