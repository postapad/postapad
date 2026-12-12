import { isImeProcessKey } from "../ime-key";
import { maybe } from "../optional-env";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { getLang, t } from "../i18n";
import { type NoteListField } from "@postapad/core";
import { getSettings } from "../settings";
import { keyName } from "../commands/keymap";
import { isMac } from "../commands/platform";
import { DateIcon, Icon } from "../icons/Icon";
import { IconButton } from "../icons/IconButton";
import { runCommand } from "../commands/registry";
import { archiveWithUndo, trashWithUndo, unarchiveWithUndo } from "./commands";
import { formatModified, noteDue, type NoteEntry, type NoteView } from "./model";
import { formatDay } from "../dates/format";
import { definedLabelsOf } from "../labels/defined";
import { dayOfTime, type DayContext } from "@postapad/core";
import { archiveNote, canWrite, restoreNote, setPinned, unarchiveNote } from "./store";
import { getNotesState, getSearchLabelNames } from "./store";
import { navigateIndex, revealOffset, visibleRange } from "./virtual";
import { useListMotion } from "../motion-content/motion";
import { openNoteOnDoubleClick, showNoteInEditor } from "../sidebar/showNote";
import {
  clearPicked,
  isPicked,
  pickByClick,
  pickExtendByKey,
  pickToggleByKey,
  startDrag,
  usePicked,
} from "../sidebar/multi-select";
import { useFlat } from "../sidebar/flat-view";
import { requestMoveNote } from "../sidebar/moveNote";
import { requestNoteMenu } from "../sidebar/noteMenuRequest";
import { requestPurge } from "../sidebar/purgeRequest";
import { NoteBadge, hasCustomStyle, requestNoteStyle } from "../note-style";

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
  /** A pane of the wide sidebar: these facts under the title (in place of the usual ones). */
  fields?: readonly NoteListField[];
}

export function Row({
  e,
  selected,
  view,
  index,
  count,
  top,
  height,
  order,
  picked,
  flat,
  fields,
}: RowProps) {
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
      data-fields={fields ? "true" : undefined}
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
          // Ctrl/Cmd+click and Shift+click pick notes; a plain click opens the note at once. The second click of a
          // double click does nothing: the dblclick that follows gives the note its own window.
          if (pickByClick(ev, e.id, order, getNotesState().selectedId)) return;
          if (ev.detail < 2) showNoteInEditor(e.id);
        }}
        onDblClick={(ev) => {
          if (ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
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
          {fields ? (
            <FieldFacts e={e} fields={fields} when={when} />
          ) : (
            <time class="note-time" dateTime={new Date(when).toISOString()}>
              {formatModified(when, Date.now(), getLang())}
            </time>
          )}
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
          {!fields && e.group === "" && !trashed && (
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
          {!fields && (full || flat) && e.group !== "" && !trashed && (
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

/** The facts a pane row shows under its title, in the order the settings give. */
export function FieldFacts({
  e,
  fields,
  when,
}: {
  e: NoteEntry;
  fields: readonly NoteListField[];
  when: number;
}) {
  const labels = fields.includes("labels")
    ? (definedLabelsOf(e, [...(getSearchLabelNames() ?? [])]) ?? [])
    : [];
  return (
    <>
      {fields.map((f) => {
        if (f === "group")
          return (
            <span
              key={f}
              class="note-group"
              data-testid="note-group"
              title={e.group === "" ? t("group.root", "No group") : e.group}
            >
              <Icon name="folder" size="sm" />{" "}
              {e.group === "" ? t("group.root", "No group") : e.group}
            </span>
          );
        if (f === "modified")
          return (
            <time
              key={f}
              class="note-time"
              data-testid="note-modified"
              dateTime={new Date(when).toISOString()}
            >
              {formatModified(when, Date.now(), getLang())}
            </time>
          );
        if (f === "created")
          return (
            <time
              key={f}
              class="note-time"
              data-testid="note-created-field"
              dateTime={new Date(e.created).toISOString()}
              title={t("sidebar.created", "Created")}
            >
              {formatModified(e.created, Date.now(), getLang())}
            </time>
          );
        return labels.length === 0 ? null : (
          <span key={f} class="note-labels" data-testid="note-labels">
            {labels.map((n) => `[${n}]`).join(" ")}
          </span>
        );
      })}
    </>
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
export function NoteList({
  list,
  selectedId,
  view,
  scope,
  fields,
  testid = "note-list",
}: {
  list: readonly NoteEntry[];
  fields?: readonly NoteListField[];
  testid?: string;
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
    // Keyboard-only multi-select: Shift+Up/Down extends from the anchor, Ctrl/Cmd+Space picks the row.
    if (!e.isComposing && !e.altKey && !isImeProcessKey(e)) {
      const at = indexOf(e.target);
      const entry = at === null ? undefined : list[at];
      if (entry && (e.ctrlKey || e.metaKey) && !e.shiftKey && e.key === " ") {
        e.preventDefault();
        pickToggleByKey(entry.id, getNotesState().selectedId);
        return;
      }
      if (
        entry &&
        e.shiftKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        (e.key === "ArrowDown" || e.key === "ArrowUp")
      ) {
        const to = Math.max(0, Math.min(count - 1, at! + (e.key === "ArrowDown" ? 1 : -1)));
        e.preventDefault();
        pickExtendByKey(order, entry.id, list[to]!.id);
        pendingFocus.current = to;
        setFocused(to);
        scrollTo(to);
        return;
      }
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
        data-testid={testid}
        ref={items}
        data-motion-sel={selIndex >= 0 ? "" : undefined}
        style={{
          height: `${count * rowHeight}px`,
          "--motion-sel-top": `${Math.max(0, selIndex) * rowHeight}px`,
          "--motion-sel-h": `${rowHeight}px`,
        }}
        onKeyDown={onKeyDown}
        onKeyUp={(e) => {
          // A button would click on the key-up of Space: Ctrl/Cmd+Space only picks (handled on key-down).
          if (e.key === " " && (e.ctrlKey || e.metaKey)) e.preventDefault();
        }}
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
              fields={fields}
            />
          );
        })}
      </ul>
    </div>
  );
}

/** Set when a list key press removes the last row: the empty state that replaces the list takes the focus. */
let emptyTakesFocus = false;

export function EmptyState({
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
