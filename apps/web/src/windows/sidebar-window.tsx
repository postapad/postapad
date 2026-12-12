// The sidebar in a window of its own (`?view=pane&pane=notes`): the note list, its search, views and groups, as in the
// main window. It is a navigator: a note picked here (click, keys, the group tree, a new note) opens in the main
// window, which comes forward. The main window tells which note it shows, so the list here marks that one.
//
// It reads and writes the notes itself, like a second tab of the app (pin, move, trash, new note), but never takes
// the vault lock: that stays with the main window, which keeps recovery, sync and plugins. It holds the Web Lock of
// its pane while it lives, which is how the main window knows the sidebar is here. Closing it, or "Attach back", puts
// the sidebar back in the main window.
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { registerBuiltinCommands } from "../commands/builtin";
import { installBackdropClose } from "../commands/backdrop";
import { installShortcutLayer } from "../commands/listener";
import { reportBooted } from "../desktop/update";
import { startFrameLock } from "../embeds/frame-lock";
import { t, useLang } from "../i18n";
import { registerNoteCommands } from "../notes/commands";
import { allowNoteWindowWrites, startNoteWindowSession } from "../notes/session";
import { Sidebar } from "../notes/Sidebar";
import { closeNote, openNote, selectedId, subscribeNotes } from "../notes/store";
import { getPlatform } from "../platform";
import { names } from "../profiles/active";
import { windowTitle } from "../profiles/view";
import { startSettingsEffects } from "../settings";
import { ToastHost } from "../shell/toast";
import { setShowNoteRedirect } from "../sidebar/showNote";
import { onWindowsMessage, postWindows } from "./channel";
import { raiseThisWindow, startRaiseListener } from "./raise";
import { setDetachOpensOnly } from "./detach";
import { holdPaneLock, watchPaneBounds } from "./pane-host";
import { SIDEBAR_PANE, type SidebarMessage } from "./route";
import { markSidebarWindow } from "./sidebar-mode";
import "./windows.css";

/** "connecting": the main window has not answered yet; "waiting": it went away (reload or close). */
type Link = "connecting" | "live" | "waiting";

let link: Link = "connecting";
const listeners = new Set<() => void>();
const changed = (): void => listeners.forEach((fn) => fn());
const setLink = (v: Link): void => {
  if (v === link) return;
  link = v;
  changed();
};

const post = (msg: SidebarMessage): void => postWindows({ type: "sidebar", msg });

/** Stops remembering this window's place (set while it lives). */
let stopBounds: () => void = () => undefined;

/** The note the main window shows (as it last said); picking it here again still brings it forward there. */
let shownThere: string | null = null;
/** The note this window last asked the main window to show; its own selection here then sends nothing more. */
let asked: string | null = null;

function focusMain(): void {
  try {
    (window.opener as Window | null)?.focus();
  } catch {
    /* no opener (the main window reloaded): the note shows there, the user brings it forward */
  }
}

/** Shows a note in the main window (straight from the click, so the main window may come forward). */
function showInMain(id: string): void {
  asked = id.toUpperCase();
  postWindows({ type: "show", noteId: asked });
  focusMain();
}

function onMessage(m: SidebarMessage): void {
  switch (m.kind) {
    case "main-here":
      setLink("live");
      return;
    case "main-gone":
      setLink("waiting");
      return;
    case "selected": {
      shownThere = m.noteId;
      // Mark the main window's note here without sending it back (it is the one shown there already).
      if (m.noteId === null) {
        asked = null;
        closeNote();
      } else if (selectedId()?.toUpperCase() !== m.noteId) {
        asked = m.noteId;
        void openNote(m.noteId);
      }
      return;
    }
    case "focus":
      raiseThisWindow();
      return;
    case "close":
      stopBounds(); // the main window forgot this window's place: closing must not write it again
      window.close();
      return;
    default:
      return; // messages for the main window
  }
}

function useLink(): Link {
  const [, bump] = useState(0);
  useEffect(() => {
    const fn = (): void => bump((n) => n + 1);
    listeners.add(fn);
    fn(); // a message that arrived between the first render and this subscription
    return () => void listeners.delete(fn);
  }, []);
  return link;
}

export function SidebarWindow() {
  useLang();
  const state = useLink();
  useEffect(() => {
    document.title = windowTitle(t("shell.sidebar.label", "Notes"));
  });
  useEffect(() => {
    stopBounds = watchPaneBounds(SIDEBAR_PANE);
    return () => stopBounds();
  }, []);
  const status =
    state === "connecting"
      ? t("sidebar.window.connecting", "Connecting to the main window…")
      : state === "waiting"
        ? t(
            "sidebar.window.waiting",
            "The main window is closed or reloading. Notes you pick open there once it is back.",
          )
        : null;
  return (
    <div class="pane-window sidebar-window" data-testid="sidebar-window" data-state={state}>
      <header class="win-bar" data-testid="win-bar">
        <h1 class="win-title" data-testid="win-title">
          {t("shell.sidebar.label", "Notes")}
        </h1>
        <div class="win-actions">
          <button
            type="button"
            class="btn btn--ghost btn--sm"
            data-testid="sidebar-attach"
            title={t("sidebar.window.attachHint", "Put the sidebar back in the main window")}
            onClick={() => window.close()}
          >
            {t("sidebar.window.attachBack", "Attach back")}
          </button>
        </div>
      </header>
      {status !== null && (
        <p class="win-status" role="status" data-testid="win-status">
          {status}
        </p>
      )}
      <aside class="sidebar" data-testid="sidebar" aria-label={t("shell.sidebar.label", "Notes")}>
        <Sidebar groupsHere />
      </aside>
      <ToastHost />
    </div>
  );
}

/** Entry of the sidebar window: settings effects, the note session (no vault lock), the commands, the lock. */
export function startSidebarWindow(root: HTMLElement): void {
  markSidebarWindow();
  startFrameLock();
  startSettingsEffects();
  registerBuiltinCommands();
  registerNoteCommands();
  installShortcutLayer();
  installBackdropClose();
  startRaiseListener();
  // A note picked here opens in the main window; a double click still gives it its own window (nothing shrinks here).
  setShowNoteRedirect((id) => {
    showInMain(id);
    void openNote(id); // marks it in this list at once
    return true;
  });
  setDetachOpensOnly(() => true);
  onWindowsMessage((m) => {
    if (m.type === "sidebar") onMessage(m.msg);
  });
  void startNoteWindowSession().then(
    () => {
      allowNoteWindowWrites();
      // Every other way a note gets picked here (keys, a new note, a link in a dialog) shows it in the main window too.
      let last = selectedId();
      subscribeNotes(() => {
        const id = selectedId();
        if (id === last) return;
        last = id;
        if (id === null) return;
        const up = id.toUpperCase();
        if (up === asked || up === shownThere) return; // sent already, or the main window's own note
        showInMain(up);
      });
      render(<SidebarWindow />, root);
      reportBooted(getPlatform().desktop);
      // Held until this page goes away: the main window follows it to know the sidebar is here. Once ours, say hello.
      holdPaneLock(names().paneLock(SIDEBAR_PANE), () => post({ kind: "hello" }));
    },
    (err: unknown) => console.warn("the sidebar window could not start", err),
  );
}
