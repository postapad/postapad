import { isImeProcessKey } from "../ime-key";
import { maybe } from "../optional-env";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { getLang, t, useLang } from "../i18n";
import { type NoteSort } from "@postapad/core";
import { getSettings } from "../settings";
import { createCompositionTracker, keyName } from "../commands/keymap";
import { isMac } from "../commands/platform";
import { DateIcon, Icon } from "../icons/Icon";
import { IconButton } from "../icons/IconButton";
import { runCommand } from "../commands/registry";
import { archiveWithUndo, trashWithUndo, unarchiveWithUndo } from "./commands";
import { formatModified, noteDue, type NoteEntry, type NoteView } from "./model";
import { formatDay } from "../dates/format";
import { dayOfTime, type DayContext } from "@postapad/core";
import {
  archiveNote,
  canWrite,
  restoreNote,
  trashedIds,
  setPinned,
  setPinnedOnly,
  setGroupFilter,
  setQuery,
  setSort,
  setView,
  unarchiveNote,
  viewCounts,
  visibleNotes,
} from "./store";
import { getNotesState, getSearchLabelNames } from "./store";
import { onNoteSearchFocus } from "./search-focus";
import { useNotes } from "./useNotes";
import { navigateIndex, revealOffset, visibleRange } from "./virtual";
import { useListMotion } from "../motion-content/motion";
import { TopicChips } from "../topics/TopicChips";
import { ImportHost } from "../io";
import { openNoteOnDoubleClick, showNoteInEditor } from "../sidebar/showNote";
import { cancelSingleClick, singleClick } from "../sidebar/click-gesture";
import { clearPicked, isPicked, pickByClick, startDrag, usePicked } from "../sidebar/multi-select";
import { useFlat, setFlat } from "../sidebar/flat-view";
import { SidebarDetachButton } from "../windows/sidebar-host";
import { GroupList } from "../sidebar/GroupList";
import { hasNoteDrag } from "../sidebar/note-drag";
import { MoveNoteDialog } from "../sidebar/MoveNoteDialog";
import { requestMoveNote } from "../sidebar/moveNote";
import { requestNoteMenu } from "../sidebar/noteMenuRequest";
import { NoteMenu } from "../sidebar/NoteMenu";
import { GroupFilterBar } from "../sidebar/GroupFilterBar";
import { useSetting } from "../sidebar/group-prefs";
import { SortControl } from "../sidebar/SortControl";
import { listSortOptions, naturalDesc } from "../sidebar/sort-options";
import { PurgeDialog } from "../sidebar/PurgeDialog";
import { requestPurge } from "../sidebar/purgeRequest";
import { NoteBadge, NoteStyleDialog, hasCustomStyle, requestNoteStyle } from "../note-style";
import { OfflineBadge } from "../pwa/OfflineBadge";
import { PluginSlots } from "../plugins/slot-host";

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

interface RowProps {
  e: NoteEntry;
  selected: boolean;
  view: NoteView;
  index: number;
  count: number;
  top: number;
  height: number;
  /** Ids of the listed notes in order (a Shift+click picks the range). */
  order: readonly string[];
  /** The note is one of the picked ones. */
  picked: boolean;
  /** The flat list: every row names its group. */
  flat: boolean;
}

function Row({ e, selected, view, index, count, top, height, order, picked, flat }: RowProps) {
  const title = e.untitled ? t("sidebar.untitled", "Untitled") : e.title;
  const when = e.trashedAt ?? e.modified;
  const trashed = view === "trash";
  const ctx: DayContext = { now: Date.now() };
  const due = trashed ? null : noteDue(e, getSearchLabelNames(), ctx);
  const dueDay = due ? dayOfTime(due.time, ctx.zone) : null;
  // Mutating actions are off until the notes are ready, and in a read-only second tab.
  const writable = canWrite();
  const full = getSettings().noteRowMode === "full";
  const act = (fn: () => Promise<unknown>) => () =>
    writable
      ? void fn().catch((err: unknown) => console.warn("note action failed", err))
      : undefined;
  return (
    <li
      class="note-row"
      data-selected={selected ? "true" : undefined}
      data-multi={picked ? "true" : undefined}
      data-row-mode={full ? "full" : "compact"}
      data-testid="note-row"
      data-index={index}
      aria-setsize={count}
      aria-posinset={index + 1}
      style={{ top: `${top}px`, height: `${height}px` }}
      draggable={writable && !trashed}
      onContextMenu={(ev) => {
        if (trashed) return;
        ev.preventDefault();
        if (!isPicked(e.id)) clearPicked();
        requestNoteMenu({
          id: e.id,
          group: e.group,
          readOnly: e.readOnly,
          x: ev.clientX,
          y: ev.clientY,
          opener: ev.currentTarget.querySelector<HTMLElement>(".note-open"),
        });
      }}
      onDragStart={(ev) => startDrag(ev, e.id)}
    >
      <button
        type="button"
        class="note-open"
        aria-current={selected ? "true" : undefined}
        onMouseDown={(ev) => {
          if (ev.shiftKey) ev.preventDefault(); // Shift+click picks a range, it does not select text
        }}
        onClick={(ev) => {
          // Ctrl/Cmd+click and Shift+click pick notes; a plain click opens the note after a moment, unless it is
          // the first half of a double click (which gives the note its own window and leaves the open note alone).
          if (pickByClick(ev, e.id, order, getNotesState().selectedId)) return;
          singleClick(ev, e.id, () => showNoteInEditor(e.id));
        }}
        onDblClick={(ev) => {
          if (ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
          cancelSingleClick();
          // Straight from the gesture, or the browser blocks the window.
          openNoteOnDoubleClick(e.id);
        }}
      >
        <span class="note-title" data-testid="note-title">
          {e.pinned && !trashed && (
            <span class="note-pin" role="img" aria-label={t("sidebar.pinned", "Pinned")}>
              <Icon name="pin" size="sm" />
            </span>
          )}
          {hasCustomStyle(e) ? (
            <NoteBadge color={e.color} shape={e.shape} />
          ) : (
            // Same column as a swatch, so every title starts at one edge.
            <span class="note-badge-gap" aria-hidden="true" />
          )}
          {title}
        </span>
        <span class="note-meta">
          <time class="note-time" dateTime={new Date(when).toISOString()}>
            {formatModified(when, Date.now(), getLang())}
          </time>
          {due && dueDay !== null && (
            <span
              class="note-due"
              data-testid="note-due"
              data-overdue={due.overdue ? "true" : undefined}
              title={due.overdue ? t("sidebar.due.overdue", "Overdue") : t("sidebar.due", "Due")}
            >
              <DateIcon /> {formatDay(dueDay, getLang(), ctx)}
            </span>
          )}
          {e.group === "" && !trashed && (
            // Only for notes outside a group: hidden in the compact row until the list is wide or the row is
            // hovered for a while (CSS); always shown in the full row.
            <time
              class="note-created"
              data-testid="note-created"
              dateTime={new Date(e.created).toISOString()}
              title={t("sidebar.created", "Created")}
            >
              {formatModified(e.created, Date.now(), getLang())}
            </time>
          )}
          {(full || flat) && e.group !== "" && !trashed && (
            <span class="note-group" data-testid="note-group" title={e.group}>
              <Icon name="folder" size="sm" /> {e.group}
            </span>
          )}
        </span>
      </button>
      <span class="note-actions">
        {trashed ? (
          <>
            <IconButton
              icon="restore"
              size="sm"
              class="note-restore"
              label={t("cmd.note.restore", "Restore note from trash")}
              aria-disabled={!writable}
              onClick={act(() => restoreNote(e.id))}
            />
            <IconButton
              icon="close"
              size="sm"
              class="note-purge"
              label={t("trash.purge", "Delete permanently")}
              data-testid="note-purge"
              aria-disabled={!writable}
              onClick={(ev) => {
                if (writable) requestPurge({ ids: [e.id], opener: ev.currentTarget });
              }}
            />
          </>
        ) : (
          <>
            {/* Touch screens: this one button replaces the quick actions below (CSS) and opens the same menu as a
                right-click, so nothing is lost and the title keeps the row. */}
            <IconButton
              icon="more"
              size="sm"
              class="note-more"
              label={t("sidebar.noteActions", "Note actions")}
              data-testid="note-more"
              aria-haspopup="menu"
              onClick={(ev) => {
                const btn = ev.currentTarget;
                const r = btn.getBoundingClientRect();
                requestNoteMenu({
                  id: e.id,
                  group: e.group,
                  readOnly: e.readOnly,
                  x: r.right,
                  y: r.bottom,
                  opener: btn,
                });
              }}
            />
            <IconButton
              icon="pin"
              size="sm"
              label={e.pinned ? t("cmd.note.unpin", "Unpin note") : t("cmd.note.pin", "Pin note")}
              aria-pressed={e.pinned}
              aria-disabled={e.readOnly || !writable}
              onClick={act(() => (e.readOnly ? Promise.resolve() : setPinned(e.id, !e.pinned)))}
            />
            {/* Only on the open note: a fifth button on every row would cover the middle of a narrow row. */}
            {selected && (
              <IconButton
                icon="palette"
                size="sm"
                label={t("cmd.note.style", "Note color and shape...")}
                data-testid="note-style"
                aria-disabled={e.readOnly || !writable}
                onClick={(ev) => {
                  if (e.readOnly || !writable) return;
                  requestNoteStyle({
                    id: e.id,
                    color: e.color,
                    shape: e.shape,
                    opener: ev.currentTarget,
                  });
                }}
              />
            )}
            <IconButton
              icon="archive"
              size="sm"
              label={
                e.archived
                  ? t("cmd.note.unarchive", "Unarchive note")
                  : t("cmd.note.archive", "Archive note")
              }
              aria-disabled={e.readOnly || !writable}
              onClick={act(() =>
                e.readOnly
                  ? Promise.resolve()
                  : e.archived
                    ? unarchiveNote(e.id)
                    : archiveNote(e.id),
              )}
            />
            <IconButton
              icon="folder"
              size="sm"
              label={t("group.moveNote", "Move note to group…")}
              data-testid="note-move"
              aria-disabled={e.readOnly || !writable}
              onClick={(ev) => {
                if (e.readOnly || !writable) return;
                requestMoveNote({
                  id: e.id,
                  group: e.group,
                  opener: ev.currentTarget,
                });
              }}
            />
            <IconButton
              icon="trash"
              size="sm"
              label={t("cmd.note.delete", "Move note to trash")}
              aria-disabled={!writable}
              onClick={act(() => trashWithUndo(e.id))}
            />
          </>
        )}
      </span>
    </li>
  );
}

/** Rows rendered above and below the visible part of the list. */
const OVERSCAN = 8;
/** Row height used until the first row is measured. */
const DEFAULT_ROW_HEIGHT = 48;

const entryId = (e: NoteEntry): string => e.id;

/** Natural height of a row: its tallest child (the row box itself has a fixed height). */
function measureRow(li: HTMLElement): number {
  let h = 0;
  for (const child of Array.from(li.children)) h = Math.max(h, (child as HTMLElement).offsetHeight);
  return h;
}

/**
 * The note list, virtualized: only the rows in view (plus a margin, plus the focused row) are in the DOM, each
 * positioned at `index * rowHeight` inside a list as tall as all rows. Each row carries its position in the
 * whole list (`aria-posinset` / `aria-setsize`). Arrow keys, Page Up/Down, Home and End move the focus between
 * rows, scrolling rows into the DOM as needed.
 */
function NoteList({
  list,
  selectedId,
  view,
  scope,
}: {
  list: readonly NoteEntry[];
  selectedId: string | null;
  view: NoteView;
  /** Changes when another list is shown (view, search, filters) rather than this one edited (motion only). */
  scope: string;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const items = useRef<HTMLUListElement>(null);
  const [rowHeight, setRowHeight] = useState(DEFAULT_ROW_HEIGHT);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(() =>
    typeof window === "undefined" ? 800 : window.innerHeight,
  );
  const [focused, setFocused] = useState<number | null>(null);
  const pendingFocus = useRef<number | null>(null);
  const [, forceRender] = useState(0);
  const measured = useRef<{ el: Element | null; ro: ResizeObserver | null }>({
    el: null,
    ro: null,
  });
  const count = list.length;
  const picked = usePicked();
  const flat = useFlat();
  const order = useMemo(() => list.map(entryId), [list]);

  // Viewport size, and the row height whenever the first row's content changes size (font size, UI zoom).
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(() => {
      setViewport(el.clientHeight);
      const li = el.querySelector<HTMLElement>(".note-row");
      const h = li ? measureRow(li) : 0;
      if (h > 0) setRowHeight(h);
    });
    ro.observe(el);
    measured.current.ro = ro;
    return () => {
      ro.disconnect();
      measured.current = { el: null, ro: null };
    };
  }, []);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const li = el.querySelector<HTMLElement>(".note-row");
    if (li) {
      const h = measureRow(li);
      if (h > 0 && h !== rowHeight) setRowHeight(h);
      const content = li.firstElementChild;
      const m = measured.current;
      if (m.ro && content && content !== m.el) {
        if (m.el) m.ro.unobserve(m.el);
        m.ro.observe(content);
        m.el = content;
      }
    }
    if (el.clientHeight > 0 && el.clientHeight !== viewport) setViewport(el.clientHeight);
    if (el.scrollTop !== scrollTop) setScrollTop(el.scrollTop); // clamped after the list shrank
    const target = pendingFocus.current;
    if (target !== null) {
      const btn = el.querySelector<HTMLElement>(`.note-row[data-index="${target}"] .note-open`);
      if (btn) {
        pendingFocus.current = null;
        btn.focus({ preventScroll: true });
      }
    }
  });

  const scrollTo = (index: number) => {
    const el = scroller.current;
    if (!el) return;
    const next = revealOffset(index, rowHeight, el.scrollTop, el.clientHeight || viewport);
    if (next !== null) {
      el.scrollTop = next;
      setScrollTop(el.scrollTop);
    }
  };

  // Keep the selected note in view when the selection changes (it may not be rendered yet). A layout effect, so
  // it runs with the render that changed the selection: a deferred effect can run after the next key press
  // (WebKit delays it to the next frame) and scroll away from the row that key just focused.
  useLayoutEffect(() => {
    if (selectedId === null) return;
    const index = list.findIndex((e) => e.id === selectedId);
    if (index >= 0) scrollTo(index);
  }, [selectedId]); // only on selection changes, as before virtualization

  const indexOf = (target: EventTarget | null): number | null => {
    const li = maybe(target as HTMLElement | null)?.closest?.<HTMLElement>(".note-row[data-index]");
    const n = li ? Number(li.dataset.index) : NaN;
    return Number.isInteger(n) ? n : null;
  };

  /** Delete moves the row's note to the trash, A toggles its archive state. Returns true when the key was used. */
  const listAction = (e: KeyboardEvent, from: number): boolean => {
    const entry = list[from];
    if (
      !entry ||
      maybe(e.target as HTMLElement).closest?.("input, textarea, select, [contenteditable]")
    )
      return false;
    // The Mac "delete" key is Backspace (forward Delete needs Fn): both trash there, as the hint says "Delete".
    const del = e.key === "Delete" || (e.key === "Backspace" && isMac());
    const key = del ? "delete" : keyName(e);
    if (key !== "delete" && key !== "a") return false;
    e.preventDefault();
    if (!canWrite() || entry.trashedAt !== null) return true;
    let run: ((id: string, opts?: { reselect?: boolean }) => Promise<void>) | null = null;
    if (key === "delete") run = trashWithUndo;
    else if (!entry.readOnly) run = entry.archived ? unarchiveWithUndo : archiveWithUndo;
    if (!run) return true;
    // The row leaves this list: keep the keyboard on the row that takes its place.
    // The last row: the list gives way to the empty state, which takes the focus when it appears.
    const next = Math.min(from, count - 2);
    if (next < 0) emptyTakesFocus = true;
    void run(entry.id, { reselect: true })
      .then(() => {
        if (next < 0) {
          const empty = document.querySelector<HTMLElement>('[data-testid="sidebar-empty"]');
          if (empty) {
            emptyTakesFocus = false;
            empty.focus({ preventScroll: true });
          }
          return;
        }
        pendingFocus.current = next;
        setFocused(next);
        forceRender((n) => n + 1); // the focus is applied by a render; focused may already equal next
      })
      .catch((err: unknown) => {
        emptyTakesFocus = false;
        console.warn("note action failed", err);
      });
    return true;
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape" && picked.size > 0 && !e.isComposing) {
      e.preventDefault();
      clearPicked();
      return;
    }
    if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const from = indexOf(e.target);
    if (from === null) return;
    if (!isImeProcessKey(e) && listAction(e, from)) return;
    const pageRows = Math.max(
      1,
      Math.floor((scroller.current?.clientHeight ?? viewport) / rowHeight),
    );
    const to = navigateIndex(e.key, from, count, pageRows);
    if (to === null) return;
    e.preventDefault();
    pendingFocus.current = to;
    setFocused(to);
    scrollTo(to);
  };

  // Cubical motion: rows glide to new places and new rows fade in; the selection pill slides between rows.
  useListMotion(items, list, entryId, rowHeight, scope);
  const selIndex = selectedId === null ? -1 : list.findIndex((e) => e.id === selectedId);

  const keep = focused !== null && focused < count ? [focused] : [];
  const rows = visibleRange({
    count,
    rowHeight,
    scrollTop,
    viewportHeight: viewport,
    overscan: OVERSCAN,
    keep,
  });

  return (
    <div class="note-list" ref={scroller} onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}>
      <ul
        class="note-list-items"
        data-testid="note-list"
        ref={items}
        data-motion-sel={selIndex >= 0 ? "" : undefined}
        style={{
          height: `${count * rowHeight}px`,
          "--motion-sel-top": `${Math.max(0, selIndex) * rowHeight}px`,
          "--motion-sel-h": `${rowHeight}px`,
        }}
        onKeyDown={onKeyDown}
        onFocusIn={(e) => setFocused(indexOf(e.target))}
        onFocusOut={(e) => {
          const next = (e as FocusEvent).relatedTarget as Node | null;
          if (!next || !(e.currentTarget as HTMLElement).contains(next)) setFocused(null);
        }}
      >
        {rows.map((i) => {
          const entry = list[i]!;
          return (
            <Row
              key={entry.id}
              e={entry}
              selected={entry.id === selectedId}
              view={view}
              index={i}
              count={count}
              top={i * rowHeight}
              height={rowHeight}
              order={order}
              picked={picked.has(entry.id.toUpperCase())}
              flat={flat}
            />
          );
        })}
      </ul>
    </div>
  );
}

/** Set when a list key press removes the last row: the empty state that replaces the list takes the focus. */
let emptyTakesFocus = false;

function EmptyState({
  view,
  searching,
  pinnedOnly,
  grouped,
}: {
  view: NoteView;
  searching: boolean;
  pinnedOnly: boolean;
  grouped: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // The list just emptied by a key press: keep the keyboard here instead of dropping it on the page.
    if (!emptyTakesFocus) return;
    emptyTakesFocus = false;
    const a = document.activeElement;
    if (!a || a === document.body) ref.current?.focus({ preventScroll: true });
  }, []);
  const noNotes = !grouped && !pinnedOnly && !searching && view !== "archive" && view !== "trash";
  const [title, hint] = grouped
    ? [
        t("sidebar.empty.groupTitle", "No notes in this group"),
        t("sidebar.empty.groupHint", "Show all notes, or drag a note onto the group."),
      ]
    : pinnedOnly
      ? [
          t("sidebar.empty.pinnedTitle", "No pinned notes"),
          t("sidebar.empty.pinnedHint", "Pin a note, or show all notes again."),
        ]
      : searching
        ? [
            t("sidebar.empty.noMatchTitle", "No matching notes"),
            t("sidebar.empty.noMatchHint", "Try different words."),
          ]
        : view === "archive"
          ? [
              t("sidebar.empty.archiveTitle", "Archive is empty"),
              t(
                "sidebar.empty.archiveHint",
                "Archived notes are kept here, out of your main list.",
              ),
            ]
          : view === "trash"
            ? [
                t("sidebar.empty.trashTitle", "Trash is empty"),
                t("sidebar.empty.trashHint", "Deleted notes wait here until you restore them."),
              ]
            : [
                t("shell.sidebar.emptyTitle", "No notes yet"),
                t("shell.sidebar.emptyHint", "Notes you create will appear here."),
              ];
  return (
    <div class="empty-state" data-testid="sidebar-empty" ref={ref} tabIndex={-1}>
      <p class="empty-title">{title}</p>
      <p class="empty-hint">{hint}</p>
      {noNotes && (
        <div class="empty-actions">
          <button
            type="button"
            class="btn btn--primary"
            data-testid="empty-new-note"
            disabled={!canWrite()}
            onClick={() => void runCommand("file.newNote")}
          >
            {t("sidebar.empty.create", "Create a note")}
          </button>
          <button
            type="button"
            class="btn"
            data-testid="empty-import"
            disabled={!canWrite()}
            onClick={() => void runCommand("file.import")}
          >
            {t("sidebar.empty.import", "Import notes")}
          </button>
        </div>
      )}
    </div>
  );
}

/** Lists the search operators in a popover under the "?" button (it floats; the note list never moves). */
function SearchHelp({ anchor, onClose }: { anchor: HTMLElement | null; onClose: () => void }) {
  const el = useRef<HTMLDivElement>(null);
  const rows: readonly [string, string][] = [
    ["label:중요", t("sidebar.search.help.label", "Notes with the label [name]")],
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
  // Placed under the button (fixed, so the sidebar's own scrolling never clips it), inside the window.
  useLayoutEffect(() => {
    const pop = el.current;
    if (!pop || !anchor) return;
    const zoom = parseFloat(document.documentElement.style.getPropertyValue("--ui-scale")) || 1;
    const bar = anchor.parentElement ?? anchor;
    const left = Math.max(8, bar.getBoundingClientRect().left + 8);
    const top = anchor.getBoundingClientRect().bottom + 4;
    pop.style.left = `${left / zoom}px`;
    pop.style.top = `${top / zoom}px`;
    pop.style.maxHeight = `${Math.max(120, window.innerHeight - top - 8) / zoom}px`;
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

  return (
    <>
      <div class="sidebar-head">
        <SearchBox />
        <button
          type="button"
          class="view-tab search-help-toggle"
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
        <div class="sidebar-tools">
          <button
            type="button"
            class="view-tab pinned-filter"
            data-testid="pinned-filter"
            aria-pressed={st.pinnedOnly}
            onClick={() => setPinnedOnly(!st.pinnedOnly)}
          >
            <Icon name="pin" size="sm" /> {t("sidebar.pinnedOnly", "Pinned")}
          </button>
          <button
            type="button"
            class="view-tab flat-toggle"
            data-testid="flat-toggle"
            aria-pressed={flat}
            title={t(
              "sidebar.flat.hint",
              "One list of all notes, grouped ones too, each row with its group name",
            )}
            onClick={() => setFlat(!flat)}
          >
            <Icon name="list" size="sm" /> {t("sidebar.flat", "Flat list")}
          </button>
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
      </div>
      <TopicChips />
      {groupsHere && !flat && <GroupList view={st.view} />}
      <GroupFilterBar group={st.groupFilter} />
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
      {!st.ready ? null : list.length === 0 ? (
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
