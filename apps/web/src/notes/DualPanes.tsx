// The note list as two panes side by side, for a wide sidebar (attached, in its own window, or the main window that
// shows only the sidebar). Each pane shows what the settings say: a group picker with that group's notes, every note,
// the latest edited, or the pinned ones. Rows, sort control and group tree are the single list's own.
import { dualLayout, type DualLayout, type NoteSort, type PaneKind } from "@postapad/core";
import { useLayoutEffect, useMemo, useState } from "preact/hooks";
import type { RefObject } from "preact";
import { t, useLang } from "../i18n";
import { narrowWindow } from "../shell/panes";
import { getSettings, setSettings } from "../settings";
import { GroupFilterBar } from "../sidebar/GroupFilterBar";
import { GroupList } from "../sidebar/GroupList";
import { useSetting } from "../sidebar/group-prefs";
import { SortControl } from "../sidebar/SortControl";
import { listSortOptions, naturalDesc } from "../sidebar/sort-options";
import { EmptyState, NoteList } from "./NoteList";
import { notesFor, setSort } from "./store";
import type { NotesState } from "./store";

/** Latest edited notes a "recent" pane lists. */
const RECENT_COUNT = 50;

const kindLabel = (k: PaneKind): string =>
  k === "group"
    ? t("sidebar.pane.group", "Groups")
    : k === "all"
      ? t("sidebar.pane.all", "All notes")
      : k === "recent"
        ? t("sidebar.pane.recent", "Recent notes")
        : t("sidebar.pane.pinned", "Pinned notes");

/**
 * The layout for the width of the sidebar this marker sits in (a pure function of the width). An attached sidebar in
 * a narrow window is an overlay and stays a single list; a window that shows only the sidebar does not.
 */
export function useDualLayout(marker: RefObject<HTMLElement>): DualLayout {
  const on = useSetting((s) => s.noteListDual) === "auto";
  const [layout, setLayout] = useState<DualLayout>("single");
  useLayoutEffect(() => {
    const aside = marker.current?.parentElement;
    if (!aside || !on) {
      setLayout("single");
      return;
    }
    const alone = aside.closest(".sidebar-window, .shell[data-detached='true']") !== null;
    const measure = () =>
      setLayout(narrowWindow() && !alone ? "single" : dualLayout(aside.offsetWidth));
    measure();
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(measure);
    ro.observe(aside);
    return () => ro.disconnect();
  }, [on]);
  return layout;
}

function Pane({
  side,
  kind,
  st,
  groupsHere,
  list,
  scope,
}: {
  side: "left" | "right";
  kind: PaneKind;
  st: NotesState;
  groupsHere: boolean;
  list: ReturnType<typeof notesFor>;
  scope: string;
}) {
  const s = getSettings();
  const fields = useSetting((x) => x.noteListFields);
  const sort: NoteSort = side === "left" ? s.noteSort : s.noteSortRight;
  const reverse = side === "left" ? s.noteSortReverse : s.noteSortRightReverse;
  const label = kindLabel(kind);
  const headId = `pane-head-${side}`;
  // A group pane with the tree in it: the tree's heading heads the pane, and the notes below get their own head.
  const ownHead = !(kind === "group" && groupsHere && st.view === "notes");
  const sortControl = kind !== "recent" && (
    <SortControl
      testid={side === "left" ? "note-sort" : "note-sort-right"}
      label={t("sidebar.sort.label", "Sort by")}
      options={listSortOptions()}
      value={sort}
      desc={naturalDesc(sort) !== reverse}
      onChange={(key, desc) => {
        const rev = desc !== naturalDesc(key as NoteSort);
        if (side === "left") setSort(key as NoteSort, rev);
        else setSettings({ noteSortRight: key, noteSortRightReverse: rev });
      }}
    />
  );
  return (
    <section
      class={`dual-pane dual-pane--${side}`}
      data-testid={`pane-${side}`}
      data-kind={kind}
      aria-labelledby={ownHead ? headId : undefined}
      aria-label={ownHead ? undefined : label}
      tabIndex={-1}
    >
      {ownHead && (
        <div class="dual-head">
          <h2 class="dual-title" id={headId}>
            {label}
          </h2>
          {st.ready && <span class="list-count dual-count">{list.length}</span>}
          {sortControl}
        </div>
      )}
      {kind === "group" && groupsHere && <GroupList view={st.view} pickOnClick />}
      {kind === "group" && <GroupFilterBar group={st.groupFilter} />}
      {!ownHead && st.ready && (
        <div class="list-head" data-testid={`list-head-${side}`}>
          <span class="list-count">
            {list.length === 1
              ? t("sidebar.list.one", "1 note")
              : t("sidebar.list.count", "{count} notes", { count: list.length })}
          </span>
          {sortControl}
        </div>
      )}
      {!st.ready ? null : list.length === 0 ? (
        <EmptyState
          view={st.view}
          searching={st.query.trim() !== ""}
          pinnedOnly={st.pinnedOnly || kind === "pinned"}
          grouped={kind === "group" && st.groupFilter !== null}
        />
      ) : (
        <NoteList
          list={list}
          selectedId={st.selectedId}
          view={st.view}
          scope={scope}
          testid={side === "left" ? "note-list" : "note-list-right"}
          fields={kind === "group" ? undefined : fields}
        />
      )}
    </section>
  );
}

/** Pane lists: each with its own sort; `group` panes follow the group the picker chose. */
function usePaneList(
  side: "left" | "right",
  kind: PaneKind,
  st: NotesState,
): ReturnType<typeof notesFor> {
  const s = getSettings();
  const sort: NoteSort =
    kind === "recent" ? "modified" : side === "left" ? s.noteSort : s.noteSortRight;
  const reverse =
    kind === "recent" ? false : side === "left" ? s.noteSortReverse : s.noteSortRightReverse;
  const full = notesFor(sort, reverse, kind === "group" ? st.groupFilter : null, kind === "pinned");
  return useMemo(() => (kind === "recent" ? full.slice(0, RECENT_COUNT) : full), [full, kind]);
}

export function DualPanes({
  layout,
  st,
  groupsHere,
}: {
  layout: Exclude<DualLayout, "single">;
  st: NotesState;
  groupsHere: boolean;
}) {
  useLang();
  const panes = useSetting((s) => s.noteListPanes);
  useSetting((s) => s.noteListFields);
  useSetting(
    (s) =>
      `${s.noteSort}${String(s.noteSortReverse)}${s.noteSortRight}${String(s.noteSortRightReverse)}`,
  );
  const left = usePaneList("left", panes.left, st);
  const right = usePaneList("right", panes.right, st);
  const scope = `${st.view}\n${st.query}\n${st.groupFilter ?? ""}\n${String(st.pinnedOnly)}`;
  // F6 (Shift+F6) moves the focus between the panes: onto the open note of the other pane, else its first note.
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "F6" || e.altKey || e.ctrlKey || e.metaKey) return;
    const root = e.currentTarget as HTMLElement;
    const panesEl = Array.from(root.querySelectorAll<HTMLElement>(":scope > .dual-pane"));
    const at = panesEl.findIndex((p) => p.contains(document.activeElement));
    const next = panesEl[(at + (e.shiftKey ? -1 : 1) + panesEl.length) % panesEl.length];
    if (!next) return;
    e.preventDefault();
    const target =
      next.querySelector<HTMLElement>(".note-row[data-selected] .note-open") ??
      next.querySelector<HTMLElement>(".note-open") ??
      next;
    target.focus({ preventScroll: true });
  };
  return (
    <div
      class="dual"
      data-testid="dual-panes"
      data-layout={layout}
      role="group"
      aria-label={t("sidebar.panes", "Note lists")}
      onKeyDown={onKeyDown}
    >
      <Pane
        side="left"
        kind={panes.left}
        st={st}
        groupsHere={groupsHere}
        list={left}
        scope={scope}
      />
      <Pane
        side="right"
        kind={panes.right}
        st={st}
        groupsHere={groupsHere}
        list={right}
        scope={scope}
      />
    </div>
  );
}
