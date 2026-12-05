// Shown above the note list while it is limited to one group: the group's path as a breadcrumb and a button
// that lists every note again.
import { useLang, t } from "../i18n";
import { setGroupFilter } from "../notes/store";
import "./sidebar.css";

export function GroupFilterBar({ group }: { group: string | null }) {
  useLang();
  if (group === null) return null;
  const parts = group.split("/");
  return (
    <div class="group-filter" data-testid="group-filter">
      <nav class="group-crumbs" aria-label={t("group.filter.label", "Showing notes in group")}>
        <ol>
          {parts.map((p, i) => (
            <li key={i} aria-current={i === parts.length - 1 ? "location" : undefined}>
              {p}
            </li>
          ))}
        </ol>
      </nav>
      <button
        type="button"
        class="view-tab"
        data-testid="group-filter-clear"
        onClick={() => setGroupFilter(null)}
      >
        {t("group.filter.clear", "Show all notes")}
      </button>
    </div>
  );
}
