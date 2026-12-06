// The notes dashboard: a table (or card list when narrow) of every note with tabs, sort and filters.
import { t, useLang } from "../../i18n";
import { BulkBar } from "./BulkBar";
import { CardList } from "./CardList";
import { Shell, useCompact } from "./Shell";
import { Table } from "./Table";
import { getDashState, useDashboardRows } from "./state";
import { newNoteFromFilter } from "./actions";
import { canWrite } from "./notes-state";

const EMPTY: Record<string, () => string> = {
  all: () => t("dash.empty.all", "No notes yet."),
  recent: () => t("dash.empty.recent", "No notes created in the last 7 days."),
  archived: () => t("dash.empty.archived", "Nothing is archived."),
  pinned: () => t("dash.empty.pinned", "No pinned notes."),
};

function Body() {
  useLang();
  const compact = useCompact();
  const { rows } = useDashboardRows();
  const st = getDashState();
  if (rows.length === 0) {
    const f = st.filter;
    const filtered = f.labels.length > 0 || f.group !== null;
    return (
      <div class="dash-empty" data-testid="dash-empty">
        <p>
          {filtered ? t("dash.empty.filtered", "No notes match these filters.") : EMPTY[st.tab]!()}
        </p>
        <button
          type="button"
          class="btn btn--primary"
          disabled={!canWrite()}
          data-testid="dash-empty-new"
          onClick={() => void newNoteFromFilter(f)}
        >
          {t("dash.newNote", "New note")}
        </button>
      </div>
    );
  }
  return (
    <>
      {compact ? <CardList rows={rows} /> : <Table rows={rows} />}
      <BulkBar rows={rows} />
    </>
  );
}

export function DashboardView() {
  return (
    <Shell>
      <Body />
    </Shell>
  );
}
