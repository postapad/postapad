// Main-window side of the group view in a window of its own. The main window keeps reading the groups, owns every
// change and the note list's filter; the window shows a snapshot and sends the user's clicks back as intents, which run
// here through the same store functions as the sidebar's own tree. The window's Web Lock tells whether it is open
// (windows/pane-host.ts); while it is open the sidebar shows a short note instead of the tree.
import { PANE_WINDOWS_SHELL_API, StorageError, groupKey, withPaneWindow } from "@postapad/core";
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { IconButton } from "../icons/IconButton";
import { HandoverRefused } from "../notes/handover";
import {
  createNote,
  createGroup,
  allEntries,
  getNotesState,
  moveNote,
  renameGroup,
  setGroupFilter,
  trashGroup,
} from "../notes/store";
import { getPlatform } from "../platform";
import { names } from "../profiles/active";
import { getSettings, setSettings, subscribeSettings } from "../settings/store";
import { showToast } from "../shell/toast";
import { onWindowsMessage, postWindows } from "../windows/channel";
import {
  createPaneHost,
  forgetPaneBounds,
  paneWindowAvailable,
  readPaneBounds,
} from "../windows/pane-host";
import { paneWindowUrl } from "../windows/route";
import {
  GROUPS_PANE,
  GROUPS_WINDOW_SIZE,
  type GroupsMessage,
  type GroupsOp,
  type GroupsSnapshot,
} from "./groups-protocol";
import { localGroupActions, type GroupTreeData } from "./group-source";
import { renameExpanded, type TreePrefs } from "./groups";
import { applyPrefsPatch, cleanPatch } from "./group-prefs";
import { setExpanded } from "./expanded-store";
import { showNoteInEditor } from "./showNote";
import { allOverviews } from "../notes/overview";
import { isSidebarWindow } from "../windows/sidebar-mode";

/** Of `groups`, the ones that have an overview page. */
function overviewGroups(groups: readonly string[]): string[] {
  const have = allOverviews();
  return groups.filter((g) => have.has(groupKey(g)));
}

/**
 * The notes in no group, as the entry `""` of the snapshot: the tree never lists them, the window's flat list does.
 */
function looseNotes(): [string, GroupsSnapshot["notes"][number][1]] {
  return [
    "",
    allEntries()
      .filter((e) => e.group === "" && e.trashedAt === null && !e.archived)
      .map((e) => ({ id: e.id, title: e.title, created: e.created, modified: e.modified })),
  ];
}

const post = (msg: GroupsMessage): void => postWindows({ type: "pane", pane: GROUPS_PANE, msg });

/** Keep in sync with NARROW in windows/detach.ts and the narrow-window breakpoint in shell.css. */
const NARROW = 700;
const narrow = (): boolean => typeof window !== "undefined" && window.innerWidth < NARROW;

let open = false;
/** The lock was looked at once since this page started (the "reopen" offer waits for it). */
let checked = false;
let rev = 0;
let latest: Omit<GroupsSnapshot, "rev"> | null = null;
let started = false;
/** This page is going away (reload or quit): a window that closes with it was not closed by the user. */
let leaving = false;
/** The group the note list's filter moved to by a rename; the groups are read again a moment later. */
let renamedFilter: string | null = null;
const listeners = new Set<() => void>();
const notify = (): void => listeners.forEach((fn) => fn());
const setOpen = (v: boolean): void => {
  if (v === open) return;
  open = v;
  notify();
};

export const isGroupsWindowOpen = (): boolean => open;
export function subscribeGroupsWindow(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

const placeInLayout = (inWindow: boolean): void => {
  const layout = getSettings().layout;
  const next = withPaneWindow(layout, GROUPS_PANE, inWindow);
  if (next !== layout) setSettings({ layout: next });
};

function sendSnapshot(): void {
  if (!open || !latest) return;
  rev = rev === 0 ? 1 : rev + 1;
  post({ kind: "snapshot", rev, ...latest });
}

const host = createPaneHost({
  lockName: () => names().paneLock(GROUPS_PANE),
  windowName: () => names().paneWindowName(GROUPS_PANE),
  url: (base) => paneWindowUrl(base, GROUPS_PANE),
  size: GROUPS_WINDOW_SIZE,
  onOpen() {
    rev = 0; // a window that says hello (again) starts over with the whole tree
    setOpen(true);
    sendSnapshot();
  },
  onEnded() {
    // Nothing follows the window besides the open flag.
  },
  onClosedByWindow() {
    if (leaving) return; // the app is closing: the layout stays, the window is offered again next time
    // Closed by the user (its close button or "Attach back"), or it crashed: the tree is in the sidebar again.
    setOpen(false);
    placeInLayout(false);
    forgetPaneBounds(GROUPS_PANE);
  },
  onAbsentAtStart() {
    checked = true; // the layout still says "in a window": the Reopen bar offers it
    notify();
    // The desktop app opens its windows without a click (the shell allows it; a browser does not).
    if (getPlatform().desktop && offerNow()) openGroupsWindow();
  },
  onFoundAtStart(h) {
    checked = true;
    h.follow();
    notify();
  },
  isOpen: () => open,
  postGone: () => {
    leaving = true;
    post({ kind: "main-gone" });
  },
});

async function runChange(c: GroupsOp): Promise<void> {
  switch (c.op) {
    case "create":
      return createGroup(c.path);
    case "rename": {
      await renameGroup(c.from, c.to);
      // The note list's filter follows the renamed group here, before the groups are read again.
      const f = getNotesState().groupFilter;
      if (f !== null && f !== "") {
        const [moved] = [...renameExpanded(new Set([f]), c.from, c.to)];
        if (moved !== f) {
          renamedFilter = moved ?? null;
          setGroupFilter(renamedFilter);
        }
      }
      return;
    }
    case "trash":
      await trashGroup(c.path);
      return;
    case "move-note":
      return moveNote(c.noteId, c.dest);
    case "new-note": {
      // The note opens in this (the main) window, like a click on a note in the window's tree.
      const id = await createNote("", { group: c.group });
      showNoteInEditor(id);
      return;
    }
    case "prefs":
      applyPrefsPatch(cleanPatch(c.patch));
      return;
    case "overview":
      // Opens in this (the main) window; the window's menu item reads the result from the next snapshot.
      return localGroupActions.openOverview!(c.path);
  }
}

function onMessage(m: GroupsMessage): void {
  switch (m.kind) {
    case "hello":
      host.hello();
      return;
    case "show":
      if (!open) return;
      showNoteInEditor(m.noteId); // the groups window is a navigator: the note opens here, in the main window
      return;
    case "filter":
      if (open) setGroupFilter(m.path);
      return;
    case "expand":
      // The window opened or closed a group: the main window keeps the open groups and sends them back.
      if (open) setExpanded(new Set(m.paths), latest?.groups);
      return;
    case "do": {
      if (!open) return;
      const id = m.id;
      runChange(m.change).then(
        () => post({ kind: "done", id, ok: true }),
        (err: unknown) => {
          const refused = err instanceof HandoverRefused; // the notice with Retry was shown here
          if (!refused) console.warn("group action failed", err);
          post({
            kind: "done",
            id,
            ok: false,
            refused,
            code: err instanceof StorageError ? err.code : null,
          });
        },
      );
      return;
    }
    default:
      return; // messages for the window
  }
}

/** Main window start: find a window that is already open (this window reloaded) and answer the group window. */
export function startGroupsWindowHost(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  onWindowsMessage((m) => {
    if (m.type === "pane") onMessage(m.msg);
  });
  host.start();
  if (typeof navigator === "undefined" || !(navigator as { locks?: LockManager }).locks)
    checked = true;
}

/** The group view can go to its own window here (a desktop pointer, Web Locks, a window wide enough). */
/** An older desktop shell refuses `?view=pane` windows: the group view then stays in the sidebar. */
const shellOpensPaneWindows = (): boolean => {
  const desktop = getPlatform().desktop;
  return !desktop || desktop.shellApi >= PANE_WINDOWS_SHELL_API;
};
export const groupsWindowAvailable = (): boolean =>
  !isSidebarWindow() && paneWindowAvailable() && !narrow() && shellOpensPaneWindows();

/** Shows or refuses the pop-up message; the browser lets only a click open a window. */
function blocked(): void {
  showToast(
    t("groups.window.blocked", "Allow pop-ups for this site to open the groups window."),
    undefined,
    5000,
  );
}

/**
 * Opens the group view in its own window (or brings it forward). Runs `window.open` synchronously: call it straight
 * from the click, key or menu handler, never after an await.
 */
export function openGroupsWindow(): boolean {
  if (open) {
    post({ kind: "focus" });
    host.focus();
    return true;
  }
  if (!groupsWindowAvailable()) return false;
  if (!host.open(readPaneBounds(GROUPS_PANE) ?? undefined)) {
    blocked();
    return false;
  }
  placeInLayout(true);
  return true;
}

/** The "Reopen groups window" button: the window comes back at its last place. */
export const reopenGroupsWindow = openGroupsWindow;

/** Puts the tree back in the sidebar and closes its window. */
export function closeGroupsWindow(): void {
  if (!open) return;
  host.markClosing();
  setOpen(false);
  placeInLayout(false);
  forgetPaneBounds(GROUPS_PANE);
  post({ kind: "close" });
}

/** Forgets that the groups window was open last time (the Reopen bar's Dismiss). */
export function dismissGroupsWindow(): void {
  placeInLayout(false);
  forgetPaneBounds(GROUPS_PANE);
}

const inLayoutNow = (): boolean => getSettings().layout.windows.includes(GROUPS_PANE);
const offerNow = (): boolean => inLayoutNow() && !open && checked && groupsWindowAvailable();

export interface GroupsWindowState {
  open: boolean;
  /** The layout says the tree was in a window last time and it is not open now. */
  offer: boolean;
}

export function useGroupsWindowState(): GroupsWindowState {
  const [, bump] = useState(0);
  useEffect(() => {
    const fn = (): void => bump((n) => n + 1);
    const off1 = subscribeGroupsWindow(fn);
    const off2 = subscribeSettings(fn);
    fn(); // a change between the first render and this subscription
    return () => {
      off1();
      off2();
    };
  }, []);
  return { open, offer: offerNow() };
}

/**
 * The sidebar's side: publishes what the tree shows to the window while it is open, and keeps the note list's filter
 * valid (the tree that did that is not drawn while the window shows it). Returns whether the window is open.
 */
export function useGroupsWindowHost(s: {
  data: GroupTreeData;
  filter: string | null;
  selectedId: string | null;
  writable: boolean;
  ready: boolean;
  expanded: ReadonlySet<string>;
  prefs: TreePrefs;
}): boolean {
  const { open: isOpen } = useGroupsWindowState();
  const { data, filter, selectedId, writable, ready, expanded, prefs } = s;
  useEffect(() => {
    if (!ready || !data.loaded) {
      latest = null;
      return;
    }
    latest = {
      rows: data.rows,
      groups: data.groups,
      notes: [...data.notes.entries(), looseNotes()],
      loose: data.loose,
      filter,
      selectedId,
      writable,
      expanded: [...expanded],
      overviews: overviewGroups(data.groups),
      prefs: {
        sort: prefs.sort,
        pins: { ...prefs.pins },
        low: [...prefs.low],
        order: Object.fromEntries(Object.entries(prefs.order).map(([k, v]) => [k, [...v]])),
      },
    };
    sendSnapshot();
  }, [data, filter, selectedId, writable, ready, expanded, prefs]);
  useEffect(() => {
    if (!isOpen || filter === null || filter === "" || !data.loaded) return;
    if (filter === renamedFilter) {
      if (data.groups.includes(filter)) renamedFilter = null; // the groups caught up with the rename
      return;
    }
    if (!data.groups.includes(filter)) setGroupFilter(null);
  }, [isOpen, filter, data.loaded, data.groups]);
  return isOpen;
}

/** The button in the tree's heading: open the groups in a window. Hidden where windows are not available. */
export function GroupsDetachButton() {
  useLang();
  useGroupsWindowState();
  if (!groupsWindowAvailable()) return null;
  const label = t("groups.window.open", "Open groups in their own window");
  return (
    <IconButton
      icon="popout"
      size="sm"
      label={label}
      data-testid="groups-detach"
      onClick={() => {
        openGroupsWindow(); // synchronous: the browser lets a click open a window only straight away
      }}
    />
  );
}

/** Shown in the sidebar while the tree is in its window. */
export function GroupsInWindow() {
  useLang();
  return (
    <section
      class="group-section"
      aria-label={t("group.title", "Groups")}
      data-testid="groups-in-window"
    >
      <div class="group-head">
        <h2 class="group-heading">{t("group.title", "Groups")}</h2>
      </div>
      <p class="sidebar-status" role="status">
        {t("groups.window.here", "The groups are open in their own window.")}
      </p>
      <div class="group-window-actions">
        <button
          type="button"
          class="btn btn--sm"
          data-testid="groups-focus"
          onClick={() => void openGroupsWindow()}
        >
          {t("groups.window.show", "Show window")}
        </button>
        <button
          type="button"
          class="btn btn--ghost btn--sm"
          data-testid="groups-attach-here"
          onClick={() => closeGroupsWindow()}
        >
          {t("groups.window.attach", "Put back in the sidebar")}
        </button>
      </div>
    </section>
  );
}

/** Test hook: forget the module state. */
export function resetGroupsHostForTests(): void {
  open = false;
  checked = false;
  rev = 0;
  latest = null;
  started = false;
  leaving = false;
  host.reset();
  listeners.clear();
}
