// The group view in a window of its own (`?view=pane&pane=groups`). It shows the main window's tree (a snapshot) and
// sends every click back there as an intent: filtering the note list, changing groups, showing a note. A click on a
// note opens it in the main window (this window is a navigator). It reads no notes and writes nothing itself. It holds
// the Web Lock of its pane while it lives, which is how the main window knows it is open. When the main window
// reloads, this window waits and takes the new main window's snapshot. Closing it, or "Attach back", puts the tree
// back in the sidebar.
import { StorageError } from "@postapad/core";
import { render } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import { registerBuiltinCommands } from "../commands/builtin";
import { installShortcutLayer } from "../commands/listener";
import { reportBooted } from "../desktop/update";
import { startFrameLock } from "../embeds/frame-lock";
import { t, useLang } from "../i18n";
import { HandoverRefused } from "../notes/handover";
import { getPlatform } from "../platform";
import { names } from "../profiles/active";
import { windowTitle } from "../profiles/view";
import { startSettingsEffects } from "../settings";
import { ToastHost } from "../shell/toast";
import { onWindowsMessage, postWindows } from "../windows/channel";
import { raiseThisWindow, startRaiseListener } from "../windows/raise";
import { holdPaneLock, watchPaneBounds } from "../windows/pane-host";
import { openNoteWindow } from "../windows/registry";
import "../windows/windows.css";
import type { GroupActions, GroupTreeData } from "./group-source";
import {
  GROUPS_PANE,
  takeSnapshot,
  type GroupsMessage,
  type GroupsOp,
  type GroupsSnapshot,
} from "./groups-protocol";
import { Tree } from "./GroupList";
import { IconButton } from "../icons/IconButton";
import { createFlatChoice } from "./flat-view";
import { MenuButton } from "../shell/menu-button";
import { MoveNoteDialog, type MoveNoteSource } from "./MoveNoteDialog";
import { NoteMenu, type NoteMenuRemote } from "./NoteMenu";
import { requestNoteMenu } from "./noteMenuRequest";
import { NO_PREFS, type TreePrefs } from "./groups";

/** "connecting": no snapshot yet; "waiting": the main window went away (reload or close). */
type Link = "connecting" | "live" | "waiting";

let link: Link = "connecting";
let snapshot: GroupsSnapshot | null = null;
const listeners = new Set<() => void>();
const changed = (): void => listeners.forEach((fn) => fn());

const post = (msg: GroupsMessage): void => postWindows({ type: "pane", pane: GROUPS_PANE, msg });

/**
 * Change numbers start at a random point per page, so an answer meant for this window before it reloaded never
 * matches a change of the reloaded page.
 */
let callId = crypto.getRandomValues(new Uint32Array(1))[0]! * 1024;
const waits = new Map<number, { ok: () => void; fail: (e: unknown) => void }>();

/** One change; resolves when the main window made it, rejects with the reason (as the sidebar's own tree gets it). */
function change(c: GroupsOp): Promise<void> {
  const id = ++callId;
  return new Promise<void>((ok, fail) => {
    waits.set(id, { ok, fail });
    post({ kind: "do", id, change: c });
  });
}

function focusMain(): void {
  try {
    (window.opener as Window | null)?.focus();
  } catch {
    /* no opener (the main window reloaded): the note shows there, the user brings it forward */
  }
}

const actions: GroupActions = {
  createGroup: (path) => change({ op: "create", path }),
  renameGroup: (from, to) => change({ op: "rename", from, to }),
  trashGroup: (path) => change({ op: "trash", path }),
  moveNote: (noteId, dest) => change({ op: "move-note", noteId, dest }),
  newNoteIn: (group) => change({ op: "new-note", group }),
  setPrefs: (patch) => void change({ op: "prefs", patch: { ...patch } }).catch(() => undefined),
  setFilter: (path) => post({ kind: "filter", path }),
  showNote: (noteId) => {
    post({ kind: "show", noteId });
    focusMain(); // the note opens in the main window (this runs inside the click)
  },
  detachNote: (noteId) => {
    openNoteWindow(noteId); // straight from the double click; the note's own window takes its edit lock
  },
  // The main window creates the page when the group has none and shows it in its editor.
  openOverview: async (path) => {
    await change({ op: "overview", path });
    focusMain();
  },
  hasOverview: (path) => snapshot?.overviews.includes(path) ?? false,
  noteMenu: requestNoteMenu,
};

/** The note menu and the "Move to group..." dialog read the groups from the snapshot and send their changes on. */
const moveSource: MoveNoteSource = {
  groups: () => Promise.resolve(snapshot?.groups ?? []),
  move: (id, dest) => change({ op: "move-note", noteId: id, dest }),
};
const flatChoice = createFlatChoice(`${names().sidebarFlat}-groups-window`);

function onMessage(m: GroupsMessage): void {
  switch (m.kind) {
    case "snapshot": {
      const next = takeSnapshot(snapshot, m);
      if (next) {
        snapshot = next;
        link = "live";
        changed();
      }
      return;
    }
    case "done": {
      const w = waits.get(m.id);
      waits.delete(m.id);
      if (!w) return;
      if (m.ok) w.ok();
      else if (m.refused) w.fail(new HandoverRefused());
      else
        w.fail(
          m.code
            ? new StorageError(m.code, "the main window could not do that")
            : new Error("failed"),
        );
      return;
    }
    case "main-gone":
      for (const w of waits.values()) w.fail(new Error("the main window went away"));
      waits.clear();
      link = "waiting";
      changed();
      return;
    case "close":
      window.close();
      return;
    case "focus":
      raiseThisWindow();
      return;
    default:
      return; // messages for the main window
  }
}

function useWindowState(): { link: Link; snapshot: GroupsSnapshot | null } {
  const [, bump] = useState(0);
  useEffect(() => {
    const fn = (): void => bump((n) => n + 1);
    listeners.add(fn);
    fn(); // a message that arrived between the first render and this subscription
    return () => void listeners.delete(fn);
  }, []);
  return { link, snapshot };
}

const EMPTY: GroupTreeData = { rows: [], groups: [], notes: new Map(), loose: 0, loaded: false };

export function GroupsWindow() {
  useLang();
  const s = useWindowState();
  useEffect(() => {
    document.title = windowTitle(t("group.title", "Groups"));
  });
  useEffect(() => watchPaneBounds(GROUPS_PANE), []);
  const snap = s.snapshot;
  const data = useMemo<GroupTreeData>(
    () =>
      snap
        ? {
            rows: snap.rows,
            groups: snap.groups,
            notes: new Map(snap.notes),
            loose: snap.loose,
            loaded: true,
          }
        : EMPTY,
    [snap],
  );
  // The open groups are the main window's; a click shows its result here at once (so two quick clicks add up), and
  // the next snapshot is the main window's word on it.
  const [local, setLocal] = useState<Set<string> | null>(null);
  useEffect(() => setLocal(null), [snap]);
  const fromSnap = useMemo(() => new Set(snap?.expanded ?? []), [snap]);
  const expanded = local ?? fromSnap;
  const treePrefs = useMemo<TreePrefs>(
    () =>
      snap
        ? {
            sort: snap.prefs.sort,
            pins: snap.prefs.pins,
            low: new Set(snap.prefs.low),
            order: snap.prefs.order,
          }
        : NO_PREFS,
    [snap],
  );
  const live = s.link === "live";
  const flat = flatChoice.use();
  const remote: NoteMenuRemote = {
    writable: live && (snap?.writable ?? false),
    low: treePrefs.low,
    moveNote: (id, dest) => change({ op: "move-note", noteId: id, dest }),
    setPrefs: (patch) => actions.setPrefs(patch),
  };
  const status =
    s.link === "connecting"
      ? t("groups.window.connecting", "Connecting to the main window…")
      : s.link === "waiting"
        ? t(
            "groups.window.waiting",
            "The main window is closed or reloading. The groups reconnect when it is back.",
          )
        : null;
  return (
    <div class="pane-window groups-window" data-testid="groups-window" data-state={s.link}>
      <header class="win-bar" data-testid="win-bar">
        <h1 class="win-title" data-testid="win-title">
          {t("group.title", "Groups")}
        </h1>
        <div class="win-actions">
          <button
            type="button"
            class="btn btn--ghost btn--sm"
            data-testid="groups-attach"
            title={t(
              "groups.window.attachHint",
              "Put the groups back in the main window's sidebar",
            )}
            onClick={() => window.close()}
          >
            {t("groups.window.attachBack", "Attach back")}
          </button>
        </div>
      </header>
      {status !== null && (
        <p class="win-status" role="status" data-testid="win-status">
          {status}
        </p>
      )}
      <div class="pane-window-body">
        <Tree
          data={data}
          filter={snap?.filter ?? null}
          selectedId={snap?.selectedId ?? null}
          ops={actions}
          dropStaleFilter={false}
          expanded={expanded}
          prefs={treePrefs}
          onExpanded={(next) => {
            setLocal(next);
            post({ kind: "expand", paths: [...next] });
          }}
          writable={live && (snap?.writable ?? false)}
          flat={flat}
          head={
            <IconButton
              icon="list"
              size="sm"
              label={t(
                "sidebar.flat.hint",
                "One list of all notes, grouped ones too, each row with its group name",
              )}
              data-testid="groups-flat-toggle"
              aria-pressed={flat}
              onClick={() => flatChoice.set(!flat)}
            />
          }
          menu={(own) =>
            own.length > 0 && (
              <MenuButton
                entries={own}
                label={t("group.menu.more", "More group actions")}
                testid="groups-more"
                menuTestid="groups-more-menu"
              />
            )
          }
        />
      </div>
      <MoveNoteDialog source={moveSource} />
      <NoteMenu remote={remote} />
      <ToastHost />
    </div>
  );
}

/** Entry of the group window: settings effects (theme, language, size), the zoom keys, the lock and the view. */
export function startGroupsWindow(root: HTMLElement): void {
  startFrameLock();
  startSettingsEffects();
  registerBuiltinCommands();
  installShortcutLayer();
  startRaiseListener();
  onWindowsMessage((m) => {
    if (m.type === "pane") onMessage(m.msg);
  });
  render(<GroupsWindow />, root);
  reportBooted(getPlatform().desktop);
  // Held until this page goes away: the main window follows it to know the window is open. Once it is ours, say hello.
  holdPaneLock(names().paneLock(GROUPS_PANE), () => post({ kind: "hello" }));
}
