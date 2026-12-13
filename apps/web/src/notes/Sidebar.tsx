import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { type NoteSort } from "@postapad/core";
import { getSettings } from "../settings";
import { createCompositionTracker } from "../commands/keymap";
import { Icon } from "../icons/Icon";
import { IconButton } from "../icons/IconButton";
import { runCommand } from "../commands/registry";
import { type NoteView } from "./model";
import {
  canWrite,
  trashedIds,
  setPinnedOnly,
  setGroupFilter,
  setQuery,
  setSort,
  setView,
  viewCounts,
  visibleNotes,
} from "./store";
import { getNotesState } from "./store";
import { onNoteSearchFocus } from "./search-focus";
import { useNotes } from "./useNotes";
import { TopicChips } from "../topics/TopicChips";
import { ImportHost } from "../io";
import { useFlat, setFlat } from "../sidebar/flat-view";
import { SidebarDetachButton } from "../windows/sidebar-host";
import { GroupList } from "../sidebar/GroupList";
import { hasNoteDrag } from "../sidebar/note-drag";
import { MoveNoteDialog } from "../sidebar/MoveNoteDialog";
import { NoteMenu } from "../sidebar/NoteMenu";
import { GroupFilterBar } from "../sidebar/GroupFilterBar";
import { useSetting } from "../sidebar/group-prefs";
import { SortControl } from "../sidebar/SortControl";
import { listSortOptions, naturalDesc } from "../sidebar/sort-options";
import { PurgeDialog } from "../sidebar/PurgeDialog";
import { requestPurge } from "../sidebar/purgeRequest";
import { NoteStyleDialog } from "../note-style";
import { OfflineBadge } from "../pwa/OfflineBadge";
import { PluginSlots } from "../plugins/slot-host";
import { NoteList, EmptyState } from "./NoteList";
import { DualPanes, useDualLayout } from "./DualPanes";

const VIEWS: readonly NoteView[] = ["notes", "archive", "trash"];

const viewLabel = (v: NoteView): string =>
  v === "notes"
    ? t("sidebar.view.notes", "Notes")
    : v === "archive"
      ? t("sidebar.view.archive", "Archive")
      : t("sidebar.view.trash", "Trash");

/** Search box: the query is committed only outside an IME composition (and once more when it ends). */
function SearchBox() {
  const composition = useRef(createCompositionTracker());
  const [text, setText] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const committed = useNotes().query;
  // The last query this box committed itself. The store notifies after a render, so `committed` can lag
  // behind what was just typed (and would overwrite the box with an older query); the live store value is
  // copied into the box only when it did not come from the box.
  const mine = useRef<string | null>(null);
  // A query set from elsewhere (a topic chip) shows in the box.
  useEffect(() => {
    const live = getNotesState().query;
    if (live === mine.current) return;
    mine.current = null;
    setText((cur) => (cur === live || composition.current.composing ? cur : live));
  }, [committed]);
  const commit = (v: string) => {
    mine.current = v;
    setQuery(v);
  };
  // Preact binds `onCompositionEnd` under a mixed-case event name that the browser never fires, so use the
  // real (lower-case) event names.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const start = () => composition.current.start();
    const end = () => {
      composition.current.end();
      commit(el.value);
    };
    el.addEventListener("compositionstart", start);
    el.addEventListener("compositionend", end);
    return () => {
      el.removeEventListener("compositionstart", start);
      el.removeEventListener("compositionend", end);
    };
  }, []);
  useEffect(
    () =>
      onNoteSearchFocus(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }),
    [],
  );
  return (
    <input
      type="search"
      class="sidebar-search"
      data-testid="note-search"
      aria-label={t("sidebar.search.label", "Search notes")}
      placeholder={t("sidebar.search.placeholder", "Search notes")}
      autocomplete="off"
      spellcheck={false}
      value={text}
      ref={inputRef}
      onInput={(e) => {
        const v = e.currentTarget.value;
        setText(v);
        if (composition.current.composing || (e as InputEvent).isComposing) return;
        commit(v);
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !composition.current.shouldIgnore(e) && text !== "") {
          e.preventDefault();
          setText("");
          commit("");
        }
      }}
    />
  );
}

/** Lists the search operators in a popover under the "?" button (it floats; the note list never moves). */
function SearchHelp({ anchor, onClose }: { anchor: HTMLElement | null; onClose: () => void }) {
  const el = useRef<HTMLDivElement>(null);
  const rows: readonly [string, string][] = [
    [
      t("sidebar.search.help.labelExample", "label:important"),
      t("sidebar.search.help.label", "Notes with the label [name]"),
    ],
    ["topic:home", t("sidebar.search.help.topic", "Notes with the topic")],
    ["color:red", t("sidebar.search.help.color", "Notes with that colour")],
    [
      "after:2026-01-15",
      t("sidebar.search.help.after", "Modified on or after a date (local time)"),
    ],
    ["before:2026-02", t("sidebar.search.help.before", "Modified before a date")],
    ["is:archived", t("sidebar.search.help.is", "Archived notes (or is:pinned for pinned ones)")],
    ["has:attachment", t("sidebar.search.help.has", "Notes linking an attachment")],
    [
      "due:overdue",
      t(
        "sidebar.search.help.due",
        "Notes or open lines due: today, tomorrow, week, month, overdue, none, 2026-12, <2026-12-10",
      ),
    ],
    ["start:today", t("sidebar.search.help.start", "Same words for the start date")],
    ["has:due", t("sidebar.search.help.hasDue", "Notes with a due date (or has:start)")],
  ];
  // Placed under the search field (fixed, so the sidebar's own scrolling never clips it), inside the window.
  useLayoutEffect(() => {
    const pop = el.current;
    if (!pop || !anchor) return;
    const zoom = parseFloat(document.documentElement.style.getPropertyValue("--ui-scale")) || 1;
    const field = anchor.parentElement ?? anchor; // the search field around the "?"
    const left = Math.max(8, field.getBoundingClientRect().left);
    const top = field.getBoundingClientRect().bottom + 4;
    pop.style.left = `${left / zoom}px`;
    pop.style.top = `${top / zoom}px`;
    pop.style.maxHeight = `${Math.max(120, window.innerHeight - top - 8) / zoom}px`;
    // Inside the sidebar when it has room for a readable popover; else its own width (it then covers the editor).
    const side = anchor.closest(".sidebar")?.getBoundingClientRect();
    pop.style.maxWidth = side && side.width >= 240 ? `${(side.right - left - 8) / zoom}px` : "";
  }, [anchor]);
  useEffect(() => {
    const away = (e: Event) => {
      const n = e.target as Node;
      if (!el.current?.contains(n) && !anchor?.contains(n)) onClose();
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [anchor, onClose]);
  return (
    <div
      class="search-help"
      data-testid="search-help"
      role="dialog"
      aria-label={t("sidebar.search.help.toggle", "Search operators")}
      ref={el}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onClose();
          anchor?.focus();
        }
      }}
    >
      <p>
        {t(
          "sidebar.search.help.intro",
          'Combine words with operators. Put - before an operator to exclude, and quotes around values with spaces, e.g. -label:done topic:"my topic".',
        )}
      </p>
      <ul>
        {rows.map(([example, text]) => (
          <li key={example}>
            <code>{example}</code> {text}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** `groupsHere`: the group tree sits in the sidebar (its place in the layout); otherwise the shell shows it elsewhere. */
export function Sidebar({ groupsHere = true }: { groupsHere?: boolean }) {
  useLang();
  const [helpOpen, setHelpOpen] = useState(false);
  const helpBtn = useRef<HTMLButtonElement>(null);
  const st = useNotes();
  // A note being dragged lets the "No group" drop row show itself (CSS reads the attribute on <html>).
  useEffect(() => {
    const root = document.documentElement;
    const start = (e: DragEvent) => {
      if (hasNoteDrag(e)) root.setAttribute("data-note-drag", "true");
    };
    const end = () => root.removeAttribute("data-note-drag");
    document.addEventListener("dragstart", start);
    document.addEventListener("dragend", end, true);
    document.addEventListener("drop", end, true);
    return () => {
      end();
      document.removeEventListener("dragstart", start);
      document.removeEventListener("dragend", end, true);
      document.removeEventListener("drop", end, true);
    };
  }, []);
  const list = visibleNotes();
  const counts = viewCounts();
  useSetting((x) => x.noteRowMode); // the rows read it
  const { noteSort: sort, noteSortReverse: reverse } = getSettings();
  const searching = st.query.trim() !== "";
  const flat = useFlat();
  const inGroup = st.groupFilter !== null && st.view === "notes";
  const marker = useRef<HTMLSpanElement>(null);
  const layout = useDualLayout(marker);
  const dual = layout !== "single";

  const pinnedToggle = (
    <button
      type="button"
      class="filter-toggle pinned-filter"
      data-testid="pinned-filter"
      aria-pressed={st.pinnedOnly}
      aria-label={t("sidebar.pinnedOnly", "Pinned")}
      title={t("sidebar.pinnedOnly", "Pinned")}
      onClick={() => setPinnedOnly(!st.pinnedOnly)}
    >
      <Icon name="pin" size="sm" />{" "}
      <span class="filter-label">{t("sidebar.pinnedOnly", "Pinned")}</span>
    </button>
  );

  return (
    <>
      <span class="dual-marker" ref={marker} hidden />
      <div class="sidebar-head">
        {/* The "?" sits inside the search field's end, so the field keeps its width at every sidebar width. */}
        <div class="sidebar-search-wrap">
          <SearchBox />
          <button
            type="button"
            class="search-help-toggle"
            data-testid="search-help-toggle"
            ref={helpBtn}
            aria-expanded={helpOpen}
            aria-haspopup="dialog"
            aria-label={t("sidebar.search.help.toggle", "Search operators")}
            title={t("sidebar.search.help.toggle", "Search operators")}
            onClick={() => setHelpOpen(!helpOpen)}
          >
            ?
          </button>
        </div>
        <IconButton
          icon="plus"
          label={t("cmd.file.newNote", "New note")}
          data-testid="new-note"
          aria-disabled={!canWrite()}
          onClick={() => void runCommand("file.newNote")}
        />
        <SidebarDetachButton />
      </div>
      {helpOpen && <SearchHelp anchor={helpBtn.current} onClose={() => setHelpOpen(false)} />}
      {/* Fixed rows, the same order at every width: the views; the filters (beside the views when the sidebar is
          wide enough for two lists); topics; groups; the list's own head (its count and sort) right above it. */}
      <div class="sidebar-bar">
        <div class="sidebar-views" role="group" aria-label={t("sidebar.views", "Show")}>
          {VIEWS.map((v) => (
            <button
              key={v}
              type="button"
              class="view-tab"
              data-testid={`view-${v}`}
              aria-pressed={st.view === v}
              onClick={() => setView(v)}
            >
              <span class="view-label">{viewLabel(v)}</span>{" "}
              <span class="view-count">{counts[v]}</span>
            </button>
          ))}
        </div>
        {dual && <div class="sidebar-filters">{pinnedToggle}</div>}
      </div>
      {!dual && (
        <div class="sidebar-filters">
          {pinnedToggle}
          <button
            type="button"
            class="filter-toggle flat-toggle"
            data-testid="flat-toggle"
            aria-pressed={flat}
            aria-label={t("sidebar.hideGroups", "Hide groups")}
            title={t(
              "sidebar.flat.hint",
              "One list of all notes, grouped ones too, each row with its group name",
            )}
            onClick={() => setFlat(!flat)}
          >
            <Icon name="list" size="sm" />{" "}
            <span class="filter-label">{t("sidebar.hideGroups", "Hide groups")}</span>
          </button>
        </div>
      )}
      <TopicChips />
      {!dual && groupsHere && !flat && <GroupList view={st.view} />}
      {!dual && <GroupFilterBar group={st.groupFilter} />}
      {searching && inGroup && (
        <div class="search-scope" data-testid="search-scope" role="status">
          <span class="search-scope-text">
            {t("sidebar.search.inGroup", "Searching in {group}", {
              group: st.groupFilter === "" ? t("group.root", "No group") : st.groupFilter!,
            })}
          </span>
          <button
            type="button"
            class="view-tab"
            data-testid="search-all"
            onClick={() => setGroupFilter(null)}
          >
            {t("sidebar.search.all", "Search all notes")}
          </button>
        </div>
      )}
      {st.view === "trash" && counts.trash > 0 && (
        <div class="trash-bar">
          <button
            type="button"
            class="view-tab"
            data-testid="trash-empty"
            aria-disabled={!canWrite()}
            onClick={(ev) => {
              if (!canWrite()) return;
              // Empty trash deletes every trashed note, also those a filter or search hides now.
              const ids = trashedIds();
              const shown = new Set(list.map((e) => e.id));
              const hidden = ids.filter((id) => !shown.has(id)).length;
              requestPurge({ ids, hidden, opener: ev.currentTarget });
            }}
          >
            {t("trash.empty", "Empty trash")}
          </button>
        </div>
      )}
      {searching && st.ready && !st.indexed && (
        <p class="sidebar-status" role="status" data-testid="search-indexing">
          {t("sidebar.search.indexing", "Still reading notes; more results may appear.")}
        </p>
      )}
      {!dual && st.ready && (
        <div class="list-head" data-testid="list-head">
          <span class="list-count" data-testid="list-count">
            {list.length === 1
              ? t("sidebar.list.one", "1 note")
              : t("sidebar.list.count", "{count} notes", { count: list.length })}
          </span>
          <SortControl
            testid="note-sort"
            label={t("sidebar.sort.label", "Sort by")}
            options={listSortOptions()}
            value={sort}
            desc={naturalDesc(sort) !== reverse}
            onChange={(key, desc) =>
              setSort(key as NoteSort, desc !== naturalDesc(key as NoteSort))
            }
          />
        </div>
      )}
      {dual ? (
        <DualPanes layout={layout} st={st} groupsHere={groupsHere} />
      ) : !st.ready ? null : list.length === 0 ? (
        <EmptyState
          view={st.view}
          searching={searching}
          pinnedOnly={st.pinnedOnly}
          grouped={st.groupFilter !== null}
        />
      ) : (
        <NoteList
          list={list}
          selectedId={st.selectedId}
          view={st.view}
          scope={`${st.view}\n${st.query}\n${st.groupFilter ?? ""}\n${String(st.pinnedOnly)}`}
        />
      )}
      <PluginSlots slot="sidebar.bottom" />
      <OfflineBadge />
      <MoveNoteDialog />
      <PurgeDialog />
      <NoteMenu />
      <NoteStyleDialog />
      <ImportHost />
    </>
  );
}
