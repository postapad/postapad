// Sort, label and group menus on the left; Export and New note on the right. Wraps on narrow widths.
import { foldSearch, type DashboardSortKey } from "@postapad/core";
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../../i18n";
import { Icon } from "../../icons/Icon";
import { getLabelDefs, subscribeLabels } from "../../labels/store";
import { groupRows } from "../../sidebar/groups";
import { SplitMenu, type MenuChoice } from "./SplitMenu";
import { newNoteFromFilter, exportIds, exportShown } from "./actions";
import { useEditsVisible } from "./edits";
import { allEntries, canWrite, useNotesRevision } from "./notes-state";
import { getSelectedIds, subscribeSelection } from "./selection";
import {
  getCounting,
  getDashState,
  setGroup,
  setLabels,
  setSortKey,
  subscribeDash,
  useDashboardRows,
} from "./state";

const SORTS: readonly { key: DashboardSortKey; label: () => string }[] = [
  { key: "modified", label: () => t("dash.sort.modified", "Last changed") },
  { key: "created", label: () => t("dash.sort.created", "Created") },
  { key: "title", label: () => t("dash.sort.title", "Title") },
  { key: "edits", label: () => t("dash.sort.edits", "Edits") },
];

function allGroupPaths(): string[] {
  const out = new Set<string>();
  for (const e of allEntries()) {
    if (e.trashedAt !== null || e.group === "") continue;
    const parts = e.group.split("/");
    for (let i = 1; i <= parts.length; i++) out.add(parts.slice(0, i).join("/"));
  }
  return [...out];
}

export function Toolbar() {
  useLang();
  useNotesRevision();
  const editsOn = useEditsVisible();
  const [, set] = useState(0);
  useEffect(() => {
    const bump = () => set((n) => n + 1);
    const offs = [subscribeDash(bump), subscribeLabels(bump), subscribeSelection(bump)];
    return () => offs.forEach((off) => off());
  }, []);
  const { rows, pendingLabels } = useDashboardRows();
  const st = getDashState();
  const counting = getCounting();
  const defs = getLabelDefs();
  const sortLabel = SORTS.find((s) => s.key === st.sort.key)!.label();

  const sortItems: MenuChoice[] = SORTS.map((s) => {
    const off = s.key === "edits" && !editsOn;
    return {
      id: s.key,
      label: s.label(),
      checked: s.key === st.sort.key,
      disabled: off,
      title: off ? t("dash.sort.editsOff", "Turn on revision history to sort by edits") : undefined,
    };
  });

  const folded = (name: string) => foldSearch(name);
  const labelItems: MenuChoice[] = [
    {
      id: "",
      label: t("dash.filter.allLabels", "All labels"),
      checked: st.filter.labels.length === 0,
    },
    ...defs.map((d) => ({
      id: folded(d.name),
      label: d.name,
      checked: st.filter.labels.includes(folded(d.name)),
    })),
  ];
  const labelValue =
    st.filter.labels.length === 0
      ? t("dash.filter.allLabels", "All labels")
      : st.filter.labels.length === 1
        ? (defs.find((d) => folded(d.name) === st.filter.labels[0])?.name ?? st.filter.labels[0]!)
        : `${st.filter.labels.length}`;

  const groups = groupRows(allGroupPaths(), []);
  const groupItems: MenuChoice[] = [
    { id: "*", label: t("dash.filter.allGroups", "All groups"), checked: st.filter.group === null },
    { id: "", label: t("dash.filter.noGroup", "No group"), checked: st.filter.group === "" },
    ...groups.map((g) => ({
      id: g.path,
      label: g.name,
      depth: g.depth,
      checked: st.filter.group === g.path,
    })),
  ];
  const groupValue =
    st.filter.group === null
      ? t("dash.filter.allGroups", "All groups")
      : st.filter.group === ""
        ? t("dash.filter.noGroup", "No group")
        : st.filter.group;

  const selected = getSelectedIds().length;
  const exportCount = exportIds(rows).length;
  return (
    <div class="dash-toolbar">
      <div class="dash-filters">
        <SplitMenu
          testid="dash-sort"
          label={t("dash.sort.label", "Sort by")}
          value={`${sortLabel} ${st.sort.dir === "asc" ? "↑" : "↓"}`}
          items={sortItems}
          onSelect={(id) => void setSortKey(id as DashboardSortKey)}
        />
        <SplitMenu
          testid="dash-label"
          label={t("dash.filter.label", "Label")}
          value={labelValue}
          items={labelItems}
          stay
          onSelect={(id) => {
            const cur = getDashState().filter.labels;
            if (id === "") setLabels([]);
            else setLabels(cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]);
          }}
        />
        <SplitMenu
          testid="dash-group"
          label={t("dash.filter.group", "Group")}
          value={groupValue}
          items={groupItems}
          onSelect={(id) => setGroup(id === "*" ? null : id)}
        />
      </div>
      <div class="dash-actions">
        {counting && (
          <span class="dash-note" role="status" data-testid="dash-counting">
            {t("dash.sort.counting", "Counting edits {done}/{total}", counting)}
          </span>
        )}
        {pendingLabels > 0 && st.filter.labels.length > 0 && (
          <span class="dash-note" role="status" data-testid="dash-indexing">
            {t("dash.filter.indexing", "{count} notes are still being read and may be missing", {
              count: pendingLabels,
            })}
          </span>
        )}
        <button
          type="button"
          class="btn btn--sm"
          data-testid="dash-export"
          disabled={exportCount === 0}
          title={t("dash.exportCount", "Export {count}", { count: exportCount })}
          data-count={exportCount}
          onClick={() => void exportShown(rows)}
        >
          <Icon name="download" size="sm" />
          <span>
            {selected > 0
              ? t("dash.exportCount", "Export {count}", { count: exportCount })
              : t("dash.export", "Export")}
          </span>
        </button>
        <button
          type="button"
          class="btn btn--sm btn--primary"
          data-testid="dash-new"
          disabled={!canWrite()}
          onClick={() => void newNoteFromFilter(st.filter)}
        >
          <Icon name="plus" size="sm" />
          <span>{t("dash.newNote", "New note")}</span>
        </button>
      </div>
    </div>
  );
}
