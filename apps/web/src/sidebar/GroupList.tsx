// Sidebar group tree (ARIA tree pattern). Groups nest; each shows its note count and can be expanded or
// collapsed (remembered in localStorage). Arrow keys, Home/End and typeahead move around; the menu (right-click,
// the Menu key, Shift+F10, F2 or the "..." button) offers New subgroup, Rename, Move to group and Delete group.
// A note can be dragged onto a group (the note row's "Move to group..." does the same from the keyboard), and a
// group onto another group. Only the rows in view are in the DOM. In the trash, groups that were deleted
// together are listed with "Restore group".
import { NOTE_MIME } from "./note-drag";
import { moveMany } from "./multi-move";
import {
  clearPicked,
  droppedIds,
  pickByClick,
  pickExtendByKey,
  pickToggleByKey,
  pickedCount,
  startDrag,
  usePicked,
} from "./multi-select";
import { isImeProcessKey } from "../ime-key";
import { StorageError, groupJoin, groupLeaf, groupParent, type GroupPath } from "@postapad/core";
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { toTime } from "../notes/model";
import { Icon } from "../icons/Icon";
import { IconButton } from "../icons/IconButton";
import { canWrite, getBackend, restoreGroup } from "../notes/store";
import { useNotes } from "../notes/useNotes";
import { localGroupActions, type GroupActions, type GroupTreeData } from "./group-source";
import { PaneMenuButton } from "../shell/pane-menu";
import { setExpanded, useExpandedGroups } from "./expanded-store";
import { GroupsInWindow, useGroupsWindowHost } from "./groups-host";
import type { MenuEntry } from "../shell/menu-button";
import { revealOffset, visibleRange } from "../notes/virtual";
import { useListMotion } from "../motion-content/motion";
import { FormDialog, NameField, NumberField, TargetField, groupErrorText } from "./dialogs";
import { GROUP_PIN, clampGroupPin, renameKeys, reorderIds, useTreePrefs } from "./group-prefs";
import { SortControl } from "./SortControl";
import { groupSortOptions, joinGroupSort, splitGroupSort } from "./sort-options";
import { HandoverRefused } from "../notes/handover";
import {
  NO_PREFS,
  canMoveGroup,
  flatRows,
  groupChoices,
  groupRows,
  movedPath,
  renameExpanded,
  sortGroupNotes,
  treeKey,
  treeRows,
  trashedGroups,
  typeaheadIndex,
  type GroupRow,
  type TreeNote,
  type TreePrefs,
  type TrashedGroup,
  type TreeRow,
} from "./groups";
import "./sidebar.css";

/** Drag-and-drop payload types (in-app only). */
export { NOTE_MIME };
const GROUP_MIME = "application/x-postapad-group";

const OVERSCAN = 6;
const DEFAULT_ROW_HEIGHT = 28;
const rowPath = (r: { path: string }): string => r.path;
const TYPEAHEAD_MS = 700;

interface Data extends GroupTreeData {
  trashed: TrashedGroup[];
}

/** Reads the groups again after the note list or a group changed (debounced; the notes themselves are not read). */
function useGroupData(revision: number, ready: boolean): Data {
  const [data, setData] = useState<Data>({
    rows: [],
    groups: [],
    notes: new Map(),
    loose: 0,
    loaded: false,
    trashed: [],
  });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!ready) return;
    return getBackend().watch((ev) => {
      if (ev.kind === "group") setTick((n) => n + 1);
    });
  }, [ready]);
  useEffect(() => {
    if (!ready) return;
    let stale = false;
    const timer = setTimeout(() => {
      void (async () => {
        const b = getBackend();
        const groups = (await b.listGroups()).filter((p) => p !== "");
        const sums = await b.list();
        const rows = groups.length === 0 ? [] : groupRows(groups, sums);
        const notes = new Map<GroupPath, TreeNote[]>();
        let loose = 0;
        for (const n of sums) {
          if (n.group === "") loose++;
          else {
            const list = notes.get(n.group) ?? [];
            list.push({
              id: n.id,
              title: n.title ?? t("sidebar.untitled", "Untitled"),
              created: toTime(n.metadata.created, n.modifiedAt),
              modified: n.modifiedAt,
              ...(n.metadata.overview === true ? { overview: true } : {}),
            });
            notes.set(n.group, list);
          }
        }
        const trashed = trashedGroups(await b.list({ in: "trash" }));
        if (!stale) setData({ rows, groups, notes, loose, loaded: true, trashed });
      })().catch((err: unknown) => console.warn("could not read the groups", err));
    }, 100);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [revision, ready, tick]);
  return data;
}

function ConfirmDelete({
  group,
  onCancel,
  onConfirm,
}: {
  group: GroupRow | null;
  onCancel: () => void;
  onConfirm: (g: GroupRow) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const shown = useRef<GroupRow | null>(null);
  if (group) shown.current = group;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (group && !el.open) el.showModal();
    if (!group && el.open) el.close();
  }, [group]);
  const g = shown.current;
  return (
    <dialog
      ref={ref}
      class="dialog"
      data-testid="group-delete-dialog"
      aria-labelledby="group-delete-title"
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
    >
      {g && (
        <div class="dialog-body">
          <h2 id="group-delete-title">{t("group.delete.title", "Delete group?")}</h2>
          <p>
            {g.count === 0
              ? t("group.delete.textEmpty", "The group {name} is empty and will be removed.", {
                  name: g.path,
                })
              : g.count === 1
                ? t(
                    "group.delete.textOne",
                    "The group {name} and its 1 note will be removed. The note goes to the Trash; you can restore it from there.",
                    { name: g.path },
                  )
                : t(
                    "group.delete.textMany",
                    "The group {name} and its {count} notes will be removed. The notes go to the Trash; you can restore them from there.",
                    { name: g.path, count: g.count },
                  )}
          </p>
          <div class="dialog-actions group-dialog-actions">
            <button type="button" autofocus data-testid="group-delete-cancel" onClick={onCancel}>
              {t("dialog.cancel", "Cancel")}
            </button>
            <button type="button" data-testid="group-delete-confirm" onClick={() => onConfirm(g)}>
              {t("group.delete.confirm", "Delete group")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}

type Dialog =
  | { kind: "create"; parent: GroupPath }
  | { kind: "rename"; path: GroupPath }
  | { kind: "move"; path: GroupPath }
  | { kind: "pin"; path: GroupPath };

interface MenuState {
  path: GroupPath;
  x: number;
  y: number;
}

const MENU_HEIGHT = 260;
/** Menu items that change only this device's view (never a note or a group), so they work in a read-only window. */
const ALWAYS_OK: ReadonlySet<string> = new Set(["group-show-notes", "group-pin", "group-unpin"]);

/**
 * The tree. It reads its data and runs its actions through `ops`, so it shows in the sidebar (the note store) and in the
 * group window (the main window's snapshot) alike. `menu` puts the heading's "⋯" menu (the owner adds its entries to
 * the tree's own: collapse and expand all), `head` adds buttons before it.
 */
export function Tree({
  data,
  filter,
  selectedId,
  ops,
  writable,
  head,
  menu: menuSlot,
  dropStaleFilter = true,
  expanded,
  onExpanded,
  prefs = NO_PREFS,
  pickOnClick = false,
  flat = false,
}: {
  /** What orders and folds the tree (the owner keeps it; changes go through `ops.setPrefs`). */
  prefs?: TreePrefs;
  data: GroupTreeData;
  filter: string | null;
  selectedId: string | null;
  ops: GroupActions;
  writable: boolean;
  head?: ComponentChildren;
  /** The heading's "⋯" menu, given the tree's own entries (none in the flat list). */
  menu?: (own: MenuEntry[]) => ComponentChildren;
  /** The groups that are open, and what to do when the user opens or closes one (the owner keeps them). */
  expanded: ReadonlySet<string>;
  onExpanded: (next: Set<string>, live: readonly GroupPath[]) => void;
  /** The tree drops a filter whose group is gone (the owner of the filter does; the group window does not). */
  dropStaleFilter?: boolean;
  /** A click on a group also shows its notes (the picker of the wide sidebar's group pane). */
  pickOnClick?: boolean;
  /** The flat list: every note in one list with its group name, no groups above it. */
  flat?: boolean;
}) {
  const [focusPath, setFocusPath] = useState<GroupPath | null>(null);
  const [menu, setMenuState] = useState<MenuState | null>(null);
  /** The group whose menu is open, known at once (the state is only read at the next render). */
  const menuFor = useRef<GroupPath | null>(null);
  const setMenu = (m: MenuState | null) => {
    menuFor.current = m?.path ?? null;
    setMenuState(m);
  };
  const [dlg, setDlg] = useState<Dialog | null>(null);
  const [name, setName] = useState("");
  const [target, setTarget] = useState<GroupPath>("");
  const [formError, setFormError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<GroupRow | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dropPath, setDropPath] = useState<string | null>(null);
  const [pinText, setPinText] = useState("");
  /** Groups whose folded (low-attention) notes are shown. */
  const [lowOpen, setLowOpen] = useState<ReadonlySet<string>>(new Set());
  const [dragOver, setDragOver] = useState<string | null>(null);
  const [rowHeight, setRowHeight] = useState(DEFAULT_ROW_HEIGHT);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(200);
  const scroller = useRef<HTMLDivElement>(null);
  const treeList = useRef<HTMLUListElement>(null);
  const section = useRef<HTMLElement>(null);
  const menuEl = useRef<HTMLDivElement>(null);
  const pending = useRef<GroupPath | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const typed = useRef({ text: "", at: 0 });

  const rows = useMemo(
    () =>
      flat
        ? flatRows(data.notes, prefs)
        : treeRows(data.rows, expanded, data.notes, prefs, lowOpen),
    [flat, data.rows, expanded, data.notes, prefs, lowOpen],
  );
  // Cubical motion: opening a group slides its children in and the rows below glide down (closing: back up).
  useListMotion(treeList, rows, rowPath, rowHeight, "");
  const tabPath =
    focusPath !== null && rows.some((r) => r.path === focusPath) ? focusPath : rows[0]?.path;
  const tabIndex = rows.findIndex((r) => r.path === tabPath);
  const shown = visibleRange({
    count: rows.length,
    rowHeight,
    scrollTop,
    viewportHeight: viewport,
    overscan: OVERSCAN,
    keep: tabIndex >= 0 ? [tabIndex] : [],
  });

  const items = () =>
    Array.from(scroller.current?.querySelectorAll<HTMLElement>("li[data-path]") ?? []);
  const itemFor = (path: GroupPath) => items().find((li) => li.dataset.path === path) ?? null;

  // Viewport height and row height (they change with the font size and the interface size).
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(() => setViewport(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    const inner = scroller.current?.querySelector<HTMLElement>(".group-row-inner");
    if (inner && inner.offsetHeight > 0 && inner.offsetHeight !== rowHeight)
      setRowHeight(inner.offsetHeight);
    // Focus a row that was asked for as soon as it is in the DOM (it may need a scroll first).
    if (pending.current !== null) {
      const li = itemFor(pending.current);
      if (li) {
        pending.current = null;
        li.focus();
      }
    }
  });

  // The menu closes on any press outside it; Escape and Tab close it from the keyboard.
  useEffect(() => {
    if (!menu) return;
    menuEl.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const away = (e: Event) => {
      if (!menuEl.current?.contains(e.target as Node)) setMenu(null);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [menu]);

  // A drag that ends anywhere (dropped elsewhere, cancelled) clears the highlight of the block it was over.
  useEffect(() => {
    const clear = () => {
      setDropPath(null);
      setDragOver(null);
    };
    document.addEventListener("dragend", clear, true);
    return () => document.removeEventListener("dragend", clear, true);
  }, []);

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
    } catch (err) {
      if (err instanceof HandoverRefused) return; // the notice with Retry was shown
      console.warn("group action failed", err);
      setError(groupErrorText(err));
    }
  };

  const remember = (next: Set<string>, live: readonly GroupPath[] = data.groups) =>
    onExpanded(next, live);
  const setOpen = (path: GroupPath, open: boolean) => {
    const next = new Set(expanded);
    if (open) next.add(path);
    else next.delete(path);
    remember(next);
  };
  const setLowOpenFor = (group: GroupPath, open: boolean) =>
    setLowOpen((cur) => {
      const next = new Set(cur);
      if (open) next.add(group);
      else next.delete(group);
      return next;
    });
  /** Opens or closes a row: a group, or the "more" row that unfolds the low-attention notes. */
  const setOpenRow = (row: TreeRow, open: boolean) =>
    row.kind === "more" ? setLowOpenFor(row.parent, open) : setOpen(row.path, open);
  const collapseAll = () => remember(new Set());
  const expandAll = () => remember(new Set(data.groups));
  const noteDrop = (e: DragEvent, g: TreeRow) => {
    setDragOver(null);
    setDropPath(null);
    const dropped = droppedIds(e);
    const id = dropped[0];
    if (!writable || !id) return;
    if (dropped.length > 1 || flat) {
      // Several notes dragged together (or any drop in the flat list, which has no order to keep): they all move into
      // this note's group.
      e.preventDefault();
      e.stopPropagation();
      void run(() => moveMany(dropped, (n) => ops.moveNote(n, g.parent)));
      return;
    }
    if (id.toUpperCase() === g.id!.toUpperCase()) return;
    e.preventDefault();
    e.stopPropagation();
    const group = g.parent;
    const shown = sortGroupNotes(
      data.notes.get(group) ?? [],
      prefs.sort,
      prefs.order[group],
      prefs.overviewFirst === true,
    ).map((n) => n.id);
    const ids = reorderIds(shown, id, g.id!);
    const inGroup = shown.some((x) => x.toUpperCase() === id.toUpperCase());
    void run(async () => {
      if (!inGroup) await ops.moveNote(id, group);
      ops.setPrefs({ groupNoteOrder: { ...prefs.order, [group]: ids }, groupNoteSort: "manual" });
    });
  };
  const picked = usePicked();
  const noteOrder = useMemo(() => rows.filter((r) => r.kind === "note").map((r) => r.id!), [rows]);
  const focusRow = (path: GroupPath) => {
    setFocusPath(path);
    const i = rows.findIndex((r) => r.path === path);
    const el = scroller.current;
    if (i >= 0 && el) {
      const to = revealOffset(i, rowHeight, el.scrollTop, el.clientHeight);
      if (to !== null) el.scrollTop = to;
    }
    const li = itemFor(path);
    if (li) li.focus();
    else pending.current = path;
  };

  const openMenu = (path: GroupPath, x: number, y: number, from: HTMLElement | null) => {
    opener.current = from;
    setMenu({
      path,
      x: Math.max(0, Math.min(x, window.innerWidth - 220)),
      y: y + MENU_HEIGHT > window.innerHeight ? Math.max(0, y - MENU_HEIGHT) : y,
    });
  };
  const closeMenu = () => {
    setMenu(null);
    opener.current?.focus();
  };
  const openMenuAt = (path: GroupPath) => {
    const li = itemFor(path);
    const r = li?.getBoundingClientRect();
    openMenu(path, (r?.left ?? 0) + 24, r?.bottom ?? 0, li);
  };

  const startDialog = (d: Dialog) => {
    setFormError(null);
    if (d.kind === "create") setName("");
    else if (d.kind === "rename") setName(groupLeaf(d.path));
    else if (d.kind === "pin") setPinText(String(prefs.pins[d.path] ?? GROUP_PIN.default));
    else setTarget(groupParent(d.path));
    setDlg(d);
  };
  const endDialog = () => {
    setDlg(null);
    if (pending.current === null) opener.current?.focus();
  };

  /** Focuses a row as soon as it is listed; it stays rendered (scrolled into the kept range) meanwhile. */
  const reveal = (path: GroupPath) => {
    pending.current = path;
    setFocusPath(path);
  };
  /** Renames or moves a group. Its expanded state follows it, and every group above it is opened. */
  const relocate = (from: GroupPath, to: GroupPath) => {
    const next = renameExpanded(expanded, from, to);
    for (let p = groupParent(to); p !== ""; p = groupParent(p)) next.add(p);
    // `data.groups` still has the old paths until the groups are read again: prune against the new ones.
    const live = [...renameExpanded(new Set(data.groups), from, to)];
    return ops.renameGroup(from, to).then(() => {
      const pins = renameKeys(prefs.pins, from, to);
      const order = renameKeys(prefs.order, from, to);
      if (JSON.stringify(pins) !== JSON.stringify(prefs.pins)) ops.setPrefs({ groupPins: pins });
      if (JSON.stringify(order) !== JSON.stringify(prefs.order))
        ops.setPrefs({ groupNoteOrder: order });
      if (filter !== null) {
        const [moved] = [...renameExpanded(new Set([filter]), from, to)];
        if (moved !== filter) ops.setFilter(moved ?? null);
      }
      remember(next, live);
      reveal(to);
    });
  };
  const moveGroup = (from: GroupPath, parent: GroupPath) => relocate(from, movedPath(from, parent));

  const submit = () => {
    if (!dlg) return;
    if (dlg.kind === "pin") {
      const n = Number(pinText);
      if (pinText.trim() === "" || !Number.isFinite(n)) return;
      ops.setPrefs({ groupPins: { ...prefs.pins, [dlg.path]: clampGroupPin(n) } });
      endDialog();
      return;
    }
    const bad = (v: string) => v.trim() === "" || /[\\/]/.test(v);
    const fail = (err: unknown) => {
      console.warn("group action failed", err);
      setFormError(groupErrorText(err));
    };
    if (dlg.kind === "move") {
      if (!canMoveGroup(dlg.path, target)) {
        endDialog();
        return;
      }
      moveGroup(dlg.path, target).then(endDialog, fail);
      return;
    }
    if (bad(name)) {
      setFormError(groupErrorText(new StorageError("invalid-input", "invalid group name")));
      return;
    }
    const leaf = name.trim();
    if (dlg.kind === "create") {
      const path = groupJoin(dlg.parent, leaf);
      ops.createGroup(path).then(() => {
        if (dlg.parent !== "") remember(new Set(expanded).add(dlg.parent));
        reveal(path);
        endDialog();
      }, fail);
    } else {
      const to = groupJoin(groupParent(dlg.path), leaf);
      if (to === dlg.path) {
        endDialog();
        return;
      }
      relocate(dlg.path, to).then(endDialog, fail);
    }
  };

  const canAccept = (e: DragEvent) =>
    writable &&
    !!e.dataTransfer &&
    (e.dataTransfer.types.includes(NOTE_MIME) || e.dataTransfer.types.includes(GROUP_MIME));
  const drop = (e: DragEvent, dest: GroupPath) => {
    setDropPath(null);
    if (!canAccept(e)) return;
    e.preventDefault();
    const notes = droppedIds(e);
    const group = e.dataTransfer?.getData(GROUP_MIME);
    if (notes.length > 0) void run(() => moveMany(notes, (n) => ops.moveNote(n, dest)));
    else if (group && canMoveGroup(group, dest)) void run(() => moveGroup(group, dest));
  };
  const dragTarget = (dest: GroupPath, keep = false) => ({
    onDragOver: (e: DragEvent) => {
      if (!canAccept(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      setDropPath(dest);
    },
    // Rows of the tree keep the highlight while the pointer moves between the rows of one block (the list clears it).
    onDragLeave: () => (keep ? undefined : setDropPath((p) => (p === dest ? null : p))),
    onDrop: (e: DragEvent) => drop(e, dest),
  });

  const onKeyDown = (e: KeyboardEvent) => {
    // Keys that belong to an IME composition never act (Safari: keyCode 229 after compositionend).
    if (e.isComposing || isImeProcessKey(e)) return;
    const li = (e.target as HTMLElement).closest<HTMLElement>('li[role="treeitem"]');
    if (!li || e.target !== li) return;
    const path = li.dataset.path!;
    const index = rows.findIndex((r) => r.path === path);
    if (index < 0) return;
    const row = rows[index]!;
    if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      e.preventDefault();
      if (row.kind === "note") {
        const r = li.getBoundingClientRect();
        openNoteMenu(row, r.left + 24, r.bottom, li);
      } else if (row.kind === "group") openMenuAt(path);
      return;
    }
    // Keyboard-only multi-select: Shift+Up/Down extends from the anchor, Ctrl/Cmd+Space picks the row, Esc drops it.
    if (e.key === "Escape" && pickedCount() > 0) {
      e.preventDefault();
      clearPicked();
      return;
    }
    if (row.kind === "note" && (e.ctrlKey || e.metaKey) && !e.shiftKey && e.key === " ") {
      e.preventDefault();
      pickToggleByKey(row.id!, selectedId);
      return;
    }
    if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const to =
          rows[Math.max(0, Math.min(rows.length - 1, index + (e.key === "ArrowDown" ? 1 : -1)))]!;
        if (row.kind === "note" && to.kind === "note") pickExtendByKey(noteOrder, row.id!, to.id!);
        focusRow(to.path);
        return;
      }
    }
    if (row.kind === "more" && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      setOpenRow(row, !row.expanded);
      return;
    }
    if (row.kind === "note" && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      ops.showNote(row.id!);
      return;
    }
    if (e.key === "F2" && row.kind === "group") {
      e.preventDefault();
      opener.current = li;
      if (writable) startDialog({ kind: "rename", path });
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const act = treeKey(e.key, rows, index, getComputedStyle(li).direction === "rtl");
    if (act) {
      e.preventDefault();
      if (act.type === "focus") focusRow(rows[act.index]!.path);
      else if (act.type === "expand") setOpenRow(row, true);
      else if (act.type === "collapse") setOpenRow(row, false);
      else setOpenRow(row, !row.expanded);
      return;
    }
    if (e.key.length === 1 && e.key !== " ") {
      const now = Date.now();
      const ty = typed.current;
      ty.text = now - ty.at > TYPEAHEAD_MS ? e.key : ty.text + e.key;
      ty.at = now;
      const hit = typeaheadIndex(rows, index, ty.text);
      if (hit >= 0) {
        e.preventDefault();
        focusRow(rows[hit]!.path);
      }
    }
  };

  // The filter follows a renamed or moved group and is dropped when its group no longer exists.
  useEffect(() => {
    if (
      dropStaleFilter &&
      filter !== null &&
      filter !== "" &&
      data.loaded &&
      !data.groups.includes(filter)
    )
      ops.setFilter(null);
  }, [dropStaleFilter, filter, data.loaded, data.groups]);

  const openNoteMenu = (row: TreeRow, x: number, y: number, from: HTMLElement | null) =>
    ops.noteMenu?.({
      id: row.id!,
      group: row.parent,
      readOnly: false,
      x,
      y,
      opener: from,
    });

  const menuRow = menu ? data.rows.find((r) => r.path === menu.path) : undefined;
  const choices = dlg?.kind === "move" ? groupChoices(data.groups, dlg.path) : [];
  const label = (r: TreeRow) => t("group.menu", "Actions for group {name}", { name: r.path });

  return (
    <section ref={section} class="group-section" aria-label={t("group.title", "Groups")}>
      <div
        class="group-head"
        data-testid="group-head"
        {...dragTarget("")}
        data-drop={dropPath === "" ? "true" : undefined}
      >
        <h2 class="group-heading">{t("group.title", "Groups")}</h2>
        <IconButton
          icon="plus"
          size="sm"
          label={t("group.new", "New group")}
          data-testid="group-new"
          aria-disabled={!writable}
          onClick={(e) => {
            if (!writable) return;
            opener.current = e.currentTarget;
            startDialog({ kind: "create", parent: "" });
          }}
        />
        {!flat && (
          <SortControl
            testid="group-sort"
            label={t("group.sort.label", "Order of notes in a group")}
            options={groupSortOptions()}
            value={splitGroupSort(prefs.sort).key}
            desc={splitGroupSort(prefs.sort).desc}
            onChange={(key, desc) => ops.setPrefs({ groupNoteSort: joinGroupSort(key, desc) })}
          />
        )}
        {head}
        {menuSlot?.(
          flat
            ? []
            : [
                {
                  id: "group-collapse-all",
                  icon: "collapseAll",
                  label: t("group.collapseAll", "Collapse all groups"),
                  run: collapseAll,
                },
                {
                  id: "group-expand-all",
                  icon: "expandAll",
                  label: t("group.expandAll", "Expand all groups"),
                  run: expandAll,
                },
              ],
        )}
      </div>
      <div
        class="group-scroll"
        ref={scroller}
        onScroll={(e) => setScrollTop((e.currentTarget as HTMLElement).scrollTop)}
      >
        <ul
          class="group-list"
          ref={treeList}
          role="tree"
          aria-label={t("group.title", "Groups")}
          data-testid="group-list"
          style={{ height: `${rows.length * rowHeight}px` }}
          onKeyDown={onKeyDown}
          onDragLeave={(e) => {
            const to = (e as DragEvent).relatedTarget as Node | null;
            if (to && e.currentTarget.contains(to)) return;
            setDropPath(null);
            setDragOver(null);
          }}
          onFocusIn={(e) => {
            const li = (e.target as HTMLElement).closest<HTMLElement>("li[data-path]");
            if (li) setFocusPath(li.dataset.path!);
          }}
        >
          {shown.map((i) => {
            const g = rows[i]!;
            if (g.kind === "note")
              return (
                <li
                  key={g.path}
                  class={`group-row group-note${g.low ? " group-row--low" : ""}`}
                  role="treeitem"
                  data-testid="group-note"
                  data-low={g.low ? "true" : undefined}
                  data-drop={dragOver === g.path ? "true" : undefined}
                  data-block={dropPath === g.parent ? "true" : undefined}
                  data-multi={picked.has(g.id!.toUpperCase()) ? "true" : undefined}
                  data-path={g.path}
                  data-note-id={g.id}
                  data-selected={g.id === selectedId ? "true" : undefined}
                  aria-level={g.depth + 1}
                  aria-posinset={g.posinset}
                  aria-setsize={g.setsize}
                  aria-selected={g.id === selectedId}
                  tabIndex={g.path === tabPath ? 0 : -1}
                  draggable={writable}
                  style={{ top: `${i * rowHeight}px`, height: `${rowHeight}px` }}
                  onMouseDown={(e) => {
                    if (e.shiftKey) e.preventDefault(); // Shift+click picks a range, it does not select text
                  }}
                  onClick={(e) => {
                    focusRow(g.path);
                    // Ctrl/Cmd+click and Shift+click pick notes (a move or a drag then takes them all); a plain click
                    // opens the note at once (the second click of a double click does nothing).
                    if (pickByClick(e, g.id!, noteOrder, selectedId)) return;
                    if (e.detail < 2) ops.showNote(g.id!);
                  }}
                  onDblClick={(e) => {
                    if (e.ctrlKey || e.metaKey || e.shiftKey) return;
                    // Double click: the note moves into its own window (straight from the gesture) and the note
                    // that was open before the first click is put back.
                    ops.detachNote(g.id!);
                  }}
                  onContextMenu={(e) => {
                    if (!ops.noteMenu) return;
                    e.preventDefault();
                    if (!picked.has(g.id!.toUpperCase())) clearPicked();
                    openNoteMenu(g, e.clientX, e.clientY, e.currentTarget);
                  }}
                  onDragStart={(e) => startDrag(e, g.id!)}
                  onDragOver={(e) => {
                    if (!writable || !e.dataTransfer?.types.includes(NOTE_MIME)) return;
                    e.preventDefault();
                    e.stopPropagation();
                    e.dataTransfer.dropEffect = "move";
                    setDragOver(g.path);
                    setDropPath(g.parent); // the whole block of the group takes the drop
                  }}
                  onDrop={(e) => noteDrop(e, g)}
                >
                  <div
                    class="group-row-inner"
                    style={{ paddingLeft: `calc(var(--space-2) + ${g.depth} * 1em)` }}
                  >
                    <span class="group-twisty" aria-hidden="true" />
                    <span class="group-name">
                      <span class="group-label">{g.name}</span>
                      {g.groupName !== undefined && (
                        <span class="group-note-group" data-testid="group-note-group">
                          {g.groupName === "" ? t("group.root", "No group") : g.groupName}
                        </span>
                      )}
                    </span>
                  </div>
                </li>
              );
            if (g.kind === "more")
              return (
                <li
                  key={g.path}
                  class="group-row group-more-row"
                  role="treeitem"
                  data-testid="group-more-row"
                  data-block={dropPath === g.parent ? "true" : undefined}
                  data-path={g.path}
                  aria-level={g.depth + 1}
                  aria-posinset={g.posinset}
                  aria-setsize={g.setsize}
                  aria-expanded={g.expanded}
                  tabIndex={g.path === tabPath ? 0 : -1}
                  style={{ top: `${i * rowHeight}px`, height: `${rowHeight}px` }}
                  onClick={() => {
                    focusRow(g.path);
                    setOpenRow(g, !g.expanded);
                  }}
                  {...dragTarget(g.parent, true)}
                >
                  <div
                    class="group-row-inner"
                    style={{ paddingLeft: `calc(var(--space-2) + ${g.depth} * 1em)` }}
                  >
                    <span
                      class="group-twisty"
                      data-open={g.expanded ? "true" : undefined}
                      aria-hidden="true"
                    >
                      <Icon name="chevron" size="sm" />
                    </span>
                    <span class="group-name">
                      <span class="group-label">
                        {g.expanded
                          ? t("group.more.hide", "Fold {count} away", { count: g.folded ?? 0 })
                          : t("group.more", "{count} more", { count: g.folded ?? 0 })}
                      </span>
                    </span>
                  </div>
                </li>
              );
            return (
              <li
                key={g.path}
                class="group-row"
                role="treeitem"
                data-testid="group-row"
                data-pin={g.pin}
                data-path={g.path}
                data-drop={dropPath === g.path ? "true" : undefined}
                data-block={dropPath === g.path ? "true" : undefined}
                aria-level={g.depth + 1}
                aria-posinset={g.posinset}
                aria-setsize={g.setsize}
                aria-expanded={g.hasChildren ? g.expanded : undefined}
                aria-current={g.path === filter ? "true" : undefined}
                data-filtered={g.path === filter ? "true" : undefined}
                tabIndex={g.path === tabPath ? 0 : -1}
                draggable={writable}
                style={{ top: `${i * rowHeight}px`, height: `${rowHeight}px` }}
                onClick={(e) => {
                  if ((e.target as HTMLElement).closest(".group-more")) return;
                  focusRow(g.path);
                  if (pickOnClick) ops.setFilter(g.path);
                  // The name of a group with an overview page opens it; the twisty and the rest of the row
                  // still fold and unfold the group.
                  if (
                    ops.openOverview &&
                    ops.hasOverview?.(g.path) === true &&
                    (e.target as HTMLElement).closest(".group-label, .group-overview")
                  ) {
                    void run(() => ops.openOverview!(g.path));
                    return;
                  }
                  if (g.hasChildren) setOpen(g.path, !g.expanded);
                }}
                onDblClick={(e) => {
                  if ((e.target as HTMLElement).closest(".group-more")) return;
                  ops.setFilter(g.path);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  // Chromium follows the Menu key (already handled on keydown) with a contextmenu event at
                  // keyup: opening again would move the menu and send the focus back to its first item.
                  if (menuFor.current === g.path) return;
                  openMenu(g.path, e.clientX, e.clientY, e.currentTarget);
                }}
                onDragStart={(e) => {
                  e.dataTransfer?.setData(GROUP_MIME, g.path);
                  if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
                }}
                {...dragTarget(g.path, true)}
              >
                <div
                  class="group-row-inner"
                  style={{ paddingLeft: `calc(var(--space-2) + ${g.depth} * 1em)` }}
                >
                  <span
                    class="group-twisty"
                    data-open={g.expanded ? "true" : undefined}
                    aria-hidden="true"
                  >
                    {g.hasChildren && <Icon name="chevron" size="sm" />}
                  </span>
                  <span class="group-name" data-testid="group-name">
                    <span class="group-label">{g.name}</span>
                    {ops.hasOverview?.(g.path) === true && (
                      <span
                        class="group-overview"
                        data-testid="group-overview-icon"
                        title={t("group.overview.open", "Open overview page")}
                      >
                        <Icon name="overview" size="sm" />
                      </span>
                    )}
                    {g.pin !== undefined && (
                      <span
                        class="group-pin"
                        data-testid="group-pin-mark"
                        title={t("group.pinned", "Pinned, priority {n}", { n: g.pin })}
                      >
                        <Icon name="pin" size="sm" />
                      </span>
                    )}
                    <span
                      class="group-count"
                      data-testid="group-count"
                      title={t("group.count", "{count} notes in this group", { count: g.count })}
                    >
                      {g.count}
                    </span>
                  </span>
                  <button
                    type="button"
                    class="btn btn--ghost btn--icon btn--sm group-more"
                    data-testid="group-menu-button"
                    tabIndex={-1}
                    aria-haspopup="menu"
                    aria-label={label(g)}
                    title={label(g)}
                    onClick={(e) => {
                      const b = e.currentTarget as HTMLElement;
                      const r = b.getBoundingClientRect();
                      openMenu(g.path, r.left, r.bottom, b.closest<HTMLElement>("li"));
                    }}
                  >
                    {"…"}
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      </div>
      <button
        type="button"
        class="group-root"
        data-testid="group-root-drop"
        data-drop={dropPath === "" ? "true" : undefined}
        aria-current={filter === "" ? "true" : undefined}
        title={t(
          "group.root.hint",
          "Show the notes that are in no group. Drop a note here to take it out of its group.",
        )}
        onClick={() => ops.setFilter(filter === "" ? null : "")}
        {...dragTarget("")}
      >
        <span class="group-label">{t("group.root", "No group")}</span>
        <span class="group-count">{data.loose}</span>
      </button>
      {error && (
        <p class="sidebar-status" role="alert">
          {error}
        </p>
      )}
      {menu && (
        <div
          class="menu-pop group-menu"
          role="menu"
          data-testid="group-menu"
          ref={menuEl}
          style={{ left: `${menu.x}px`, top: `${menu.y}px` }}
          onKeyDown={(e) => {
            if (e.isComposing || isImeProcessKey(e)) return;
            const all = Array.from(
              menuEl.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [],
            );
            const at = all.indexOf(document.activeElement as HTMLElement);
            if (e.key === "Escape" || e.key === "Tab") {
              e.preventDefault();
              closeMenu();
            } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              const step = e.key === "ArrowDown" ? 1 : -1;
              all[(at + step + all.length) % all.length]?.focus();
            }
          }}
        >
          {(
            [
              [
                "group-new-note",
                t("group.newNoteHere", "New note in this group"),
                () => void run(() => ops.newNoteIn(menu.path)),
              ],
              ...(ops.openOverview
                ? ([
                    [
                      "group-overview",
                      ops.hasOverview?.(menu.path)
                        ? t("group.overview.open", "Open overview page")
                        : t("group.overview.create", "Create overview page"),
                      () => void run(() => ops.openOverview!(menu.path)),
                    ],
                  ] as const)
                : []),
              [
                "group-show-notes",
                t("group.filter.show", "Show notes in this group"),
                () => ops.setFilter(menu.path),
              ],
              [
                "group-new-sub",
                t("group.newSub", "New subgroup…"),
                () => startDialog({ kind: "create", parent: menu.path }),
              ],
              [
                "group-rename",
                t("group.rename", "Rename…"),
                () => startDialog({ kind: "rename", path: menu.path }),
              ],
              [
                "group-move",
                t("group.move", "Move to group…"),
                () => startDialog({ kind: "move", path: menu.path }),
              ],
              [
                "group-pin",
                prefs.pins[menu.path] === undefined
                  ? t("group.pin", "Pin to top…")
                  : t("group.pin.change", "Change pin priority…"),
                () => startDialog({ kind: "pin", path: menu.path }),
              ],
              ...(prefs.pins[menu.path] === undefined
                ? []
                : ([
                    [
                      "group-unpin",
                      t("group.unpin", "Unpin"),
                      () => {
                        const rest = Object.fromEntries(
                          Object.entries(prefs.pins).filter(([p]) => p !== menu.path),
                        );
                        ops.setPrefs({ groupPins: rest });
                      },
                    ],
                  ] as const)),
              [
                "group-delete",
                t("group.delete", "Delete group"),
                () => {
                  if (menuRow) setConfirm(menuRow);
                },
              ],
            ] as readonly (readonly [string, string, () => void])[]
          ).map(([id, text, go]) => (
            <button
              key={id}
              type="button"
              role="menuitem"
              class="menu-item"
              data-testid={id}
              aria-disabled={!writable && !ALWAYS_OK.has(id)}
              onClick={() => {
                setMenu(null);
                if (writable || ALWAYS_OK.has(id)) go();
              }}
            >
              <span class="menu-label">{text}</span>
            </button>
          ))}
        </div>
      )}
      <FormDialog
        open={dlg?.kind === "create" || dlg?.kind === "rename"}
        testid="group-name-dialog"
        title={
          dlg?.kind === "rename"
            ? t("group.rename.title", "Rename group")
            : dlg?.kind === "create" && dlg.parent !== ""
              ? t("group.create.titleSub", "New subgroup in {parent}", { parent: dlg.parent })
              : t("group.new", "New group")
        }
        confirm={
          dlg?.kind === "rename"
            ? t("group.rename.confirm", "Rename")
            : t("group.create.confirm", "Create")
        }
        error={formError}
        onCancel={endDialog}
        onSubmit={submit}
      >
        <NameField label={t("group.name", "Name")} value={name} onInput={setName} />
      </FormDialog>
      <FormDialog
        open={dlg?.kind === "pin"}
        testid="group-pin-dialog"
        title={t("group.pin.title", "Pin group {name}", {
          name: dlg?.kind === "pin" ? dlg.path : "",
        })}
        confirm={t("group.pin.confirm", "Pin")}
        error={null}
        onCancel={endDialog}
        onSubmit={submit}
      >
        <NumberField
          label={t("group.pin.priority", "Priority")}
          hint={t(
            "group.pin.hint",
            "A higher number sits higher: 900 puts the group at the very top.",
          )}
          value={pinText}
          min={GROUP_PIN.min}
          max={GROUP_PIN.max}
          onInput={setPinText}
        />
      </FormDialog>
      <FormDialog
        open={dlg?.kind === "move"}
        testid="group-move-dialog"
        title={t("group.move.title", "Move group {name}", {
          name: dlg?.kind === "move" ? dlg.path : "",
        })}
        confirm={t("group.move.confirm", "Move")}
        error={formError}
        onCancel={endDialog}
        onSubmit={submit}
      >
        <TargetField
          label={t("group.move.into", "Move into")}
          choices={choices}
          value={target}
          onChange={setTarget}
        />
      </FormDialog>
      <ConfirmDelete
        group={confirm}
        onCancel={() => {
          setConfirm(null);
          opener.current?.focus();
        }}
        onConfirm={(g: GroupRow) => {
          setConfirm(null);
          void run(() => ops.trashGroup(g.path));
        }}
      />
    </section>
  );
}

export function GroupList({
  view,
  pickOnClick = false,
}: {
  view: "notes" | "archive" | "trash";
  pickOnClick?: boolean;
}) {
  useLang();
  const st = useNotes();
  const data = useGroupData(st.revision, st.ready);
  const expanded = useExpandedGroups();
  const prefs = useTreePrefs();
  const [error, setError] = useState<string | null>(null);
  const writable = canWrite();
  const windowOpen = useGroupsWindowHost({
    data,
    filter: st.groupFilter,
    selectedId: st.selectedId,
    writable,
    ready: st.ready,
    expanded,
    prefs,
  });

  if (view === "archive" || !st.ready) return null;
  if (view === "trash") {
    const { trashed } = data;
    if (trashed.length === 0) return null;
    return (
      <section class="group-section" aria-label={t("group.trash.title", "Deleted groups")}>
        <h2 class="group-heading">{t("group.trash.title", "Deleted groups")}</h2>
        <ul class="group-list group-list--flat" data-testid="trashed-group-list">
          {trashed.map((g) => (
            <li class="group-row" key={`${g.trashedAt}|${g.path}`} data-testid="trashed-group-row">
              <div class="group-row-inner">
                <span class="group-name">
                  <span class="group-label">{g.path}</span>
                  <span class="group-count">{g.count}</span>
                </span>
                <button
                  type="button"
                  class="group-restore"
                  data-testid="group-restore"
                  aria-disabled={!writable}
                  aria-label={t("group.restore.label", "Restore group {name}", { name: g.path })}
                  onClick={() => {
                    if (!writable) return;
                    setError(null);
                    restoreGroup(g.path, g.trashedAt).catch((err: unknown) => {
                      console.warn("group action failed", err);
                      setError(groupErrorText(err));
                    });
                  }}
                >
                  {t("group.restore", "Restore group")}
                </button>
              </div>
            </li>
          ))}
        </ul>
        {error && (
          <p class="sidebar-status" role="alert">
            {error}
          </p>
        )}
      </section>
    );
  }
  if (windowOpen) return <GroupsInWindow />;
  return (
    <Tree
      data={data}
      filter={st.groupFilter}
      selectedId={st.selectedId}
      ops={localGroupActions}
      writable={writable}
      menu={(own) => <PaneMenuButton pane="groups" extra={own} />}
      expanded={expanded}
      onExpanded={setExpanded}
      prefs={prefs}
      pickOnClick={pickOnClick}
    />
  );
}
