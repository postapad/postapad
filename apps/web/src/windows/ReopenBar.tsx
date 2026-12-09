// "Reopen N windows": after a restart, offers the note windows that were open last time. A button, because only a click
// lets the browser open windows. The windows come back at their last positions.
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import {
  dismissGroupsWindow,
  reopenGroupsWindow,
  useGroupsWindowState,
} from "../sidebar/groups-host";
import { reopenSavedWindows } from "./commands";
import { dismissSidebarWindow, openSidebarWindow, useSidebarWindowState } from "./sidebar-host";
import {
  forgetWindow,
  reopenable,
  subscribeOpenWindows,
  windowRegistryReady,
  windowsAvailable,
} from "./registry";

/** After a restart: the group view was in its own window last time; a click opens it again at its place. */
function GroupsReopen() {
  useLang();
  const { offer } = useGroupsWindowState();
  if (!offer) return null;
  return (
    <div class="reopen-bar" role="status" data-testid="reopen-groups-bar">
      <span>{t("groups.reopen.text", "The groups window was open last time.")}</span>
      <button
        type="button"
        class="btn btn--sm"
        data-testid="reopen-groups"
        onClick={() => void reopenGroupsWindow()}
      >
        {t("groups.reopen.button", "Reopen groups window")}
      </button>
      <button
        type="button"
        class="btn btn--ghost btn--sm"
        data-testid="reopen-groups-dismiss"
        onClick={() => dismissGroupsWindow()}
      >
        {t("window.reopen.dismiss", "Dismiss")}
      </button>
    </div>
  );
}

/** After a restart: the sidebar was in its own window last time; a click opens it again at its place. */
function SidebarReopen() {
  useLang();
  const { offer } = useSidebarWindowState();
  if (!offer) return null;
  return (
    <div class="reopen-bar" role="status" data-testid="reopen-sidebar-bar">
      <span>{t("sidebar.reopen.text", "The sidebar was in its own window last time.")}</span>
      <button
        type="button"
        class="btn btn--sm"
        data-testid="reopen-sidebar"
        onClick={() => void openSidebarWindow()}
      >
        {t("sidebar.reopen.button", "Reopen sidebar window")}
      </button>
      <button
        type="button"
        class="btn btn--ghost btn--sm"
        data-testid="reopen-sidebar-dismiss"
        onClick={() => dismissSidebarWindow()}
      >
        {t("window.reopen.dismiss", "Dismiss")}
      </button>
    </div>
  );
}

export function ReopenBar() {
  useLang();
  const [ready, setReady] = useState(false);
  const [, bump] = useState(0);
  useEffect(() => {
    let live = true;
    void windowRegistryReady().then(() => live && setReady(true));
    const off = subscribeOpenWindows(() => bump((n) => n + 1));
    return () => {
      live = false;
      off();
    };
  }, []);
  if (!ready || !windowsAvailable()) return null;
  const list = reopenable();
  if (list.length === 0)
    return (
      <>
        <SidebarReopen />
        <GroupsReopen />
      </>
    );
  return (
    <>
      <SidebarReopen />
      <GroupsReopen />
      <div class="reopen-bar" role="status" data-testid="reopen-bar">
        <span>
          {t("window.reopen.text", "{n} note windows were open last time.", { n: list.length })}
        </span>
        <button
          type="button"
          class="btn btn--sm"
          data-testid="reopen-windows"
          onClick={() => {
            reopenSavedWindows();
            bump((n) => n + 1);
          }}
        >
          {t("window.reopen.button", "Reopen {n} windows", { n: list.length })}
        </button>
        <button
          type="button"
          class="btn btn--ghost btn--sm"
          data-testid="reopen-dismiss"
          onClick={() => {
            list.forEach((w) => forgetWindow(w.noteId));
            bump((n) => n + 1);
          }}
        >
          {t("window.reopen.dismiss", "Dismiss")}
        </button>
      </div>
    </>
  );
}
