import { useEffect, useRef, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { EDITOR_MIN_WIDTH, SIDEBAR_WIDTH, clampSidebarWidth } from "@postapad/core";
import { getSettings, SettingsDialog, setSettings } from "../settings";
import { ManageProfilesDialog } from "../profiles/ManageProfilesDialog";
import { useCommandState } from "../commands/platform";
import { Sidebar } from "../notes/Sidebar";
import { ErrorBoundary } from "../debug/ErrorBoundary";
import { ViewsPane } from "../views";
import { DatePicker } from "../dates";
import { BoardPane } from "../board";
import "../panels/dock.css";
import { PaneStack, effectiveLayout, narrowWindow, panesIn, renderPanes } from "./panes";
import { EditorPane } from "../editor/EditorPane";
import { MenuBar } from "./MenuBar";
import { ViewBar } from "./ViewBar";
import { CommandPalette } from "./CommandPalette";
import { LabelsDialog } from "../labels";
import { SkillsDialog } from "../ai/skills";
import { ToastHost } from "./toast";
import { AboutDialog } from "../about/AboutDialog";
import { GroupDialog } from "../plugins/ui/GroupDialog";
import { OriginDialog } from "../plugins/ui/OriginDialog";
import { PairingDialog } from "../share/pairing/PairingDialog";
import { ShortcutDialog } from "./ShortcutDialog";
import { ShareDialog } from "../share/ShareDialog";
import { LiveShareHost } from "../collab/live-share";
import { ReceiveHost } from "../share/receive/ReceiveHost";
import { HistoryDialog } from "../revisions";
import { RepoHistoryDialog } from "../git/history";
import { ConflictDialog, SyncReportDialog } from "../git/conflicts";
import { UpdateDialog } from "../update";
import { NotePicker } from "../editor/links/NotePicker";
import { PrintDialog } from "../print/PrintDialog";
import { LinkTextsDialog } from "../notes/link-texts-ui";
import { RepointLinksDialog, SplitNoteDialog } from "../notes/split-ui";
import { AiDialog, AiPanel } from "../ai/panel";
import { AiParamsDialog } from "../ai/params/ParamsDialog";
import { ReopenBar } from "../windows/ReopenBar";
import { RemoteBanner } from "../collab/RemoteBanner";
import { ConnectResume, ConnectVaultDialog } from "../collab/ConnectVault";
import { PublicRepoBar } from "../git/PublicRepoBar";
import { growingWide, isDetached, subscribeDetached } from "../windows/detach";
import { useSidebarWindowState } from "../windows/sidebar-host";
import "../windows/windows.css";

const STEP = 16;

/** A widened sidebar leaves the editor at least EDITOR_MIN_WIDTH of this window (never below the sidebar minimum). */
function fitToWindow(w: number): number {
  const zoom = parseFloat(document.documentElement.style.getPropertyValue("--ui-scale")) || 1;
  const room = Math.floor(window.innerWidth / zoom) - EDITOR_MIN_WIDTH;
  return Math.max(SIDEBAR_WIDTH.min, Math.min(clampSidebarWidth(w), room));
}

export function Shell() {
  useLang();
  useCommandState(); // settings changes re-render the layout
  const s = getSettings();
  // Where the panes sit (a narrow window ignores it: its sidebar and dock are overlays).
  const layout = effectiveLayout(s.layout);
  const groupsLeft = layout.slots.left.includes("groups");
  const leftPanes = panesIn(layout, "left");
  const bottomPanes = panesIn(layout, "bottom");
  const [drag, setDrag] = useState<number | null>(null);
  const startRef = useRef<{ x: number; w: number; zoom: number } | null>(null);
  const width = drag ?? s.sidebarWidth;
  // The open note moved into its own window: this window shows only the sidebar until a note is picked again.
  const [detached, setDetached] = useState(isDetached);
  useEffect(() => subscribeDetached(() => setDetached(isDetached())), []);
  // The sidebar in its own window: this window shows only the editor (a note picked there opens here).
  const sidebarAway = useSidebarWindowState().open;
  const showSidebar = (s.sidebarVisible || detached) && !sidebarAway;

  const onPointerDown = (e: PointerEvent) => {
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const zoom = parseFloat(document.documentElement.style.getPropertyValue("--ui-scale")) || 1;
    startRef.current = { x: e.clientX, w: s.sidebarWidth, zoom };
    e.preventDefault();
  };
  const onPointerMove = (e: PointerEvent) => {
    const st = startRef.current;
    if (st) setDrag(fitToWindow(st.w + (e.clientX - st.x) / st.zoom)); // pointer px -> layout px
  };
  const onPointerUp = () => {
    if (startRef.current && drag !== null) setSettings({ sidebarWidth: drag });
    startRef.current = null;
    setDrag(null);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const w = s.sidebarWidth;
    const next =
      e.key === "ArrowLeft"
        ? w - STEP
        : e.key === "ArrowRight"
          ? w + STEP
          : e.key === "Home"
            ? SIDEBAR_WIDTH.min
            : e.key === "End"
              ? SIDEBAR_WIDTH.max
              : null;
    if (next === null) return;
    e.preventDefault();
    setSettings({ sidebarWidth: fitToWindow(next) });
  };

  // In a narrow window the sidebar is an overlay: opening a note (or pressing Esc inside it) puts it away. Not while
  // only the sidebar is shown, nor when the pick is about to widen a sidebar-only window again (it stays beside).
  const closeOverlay = () => {
    if (isDetached() || growingWide()) return;
    if (narrowWindow() && getSettings().sidebarVisible) setSettings({ sidebarVisible: false });
  };

  // The full dashboard (views/ViewsPane.tsx sets data-dash-full on <html>) hides the sidebar; on a narrow window
  // the drawer is put away too, so it is not waiting open when the dashboard is closed.
  useEffect(() => {
    const root = document.documentElement;
    const obs = new MutationObserver(() => {
      if (root.dataset.dashFull === "true") closeOverlay();
    });
    obs.observe(root, { attributes: true, attributeFilter: ["data-dash-full"] });
    return () => obs.disconnect();
  }, []);

  return (
    <div
      class="shell"
      data-detached={detached && !sidebarAway ? "true" : undefined}
      data-sidebar-window={sidebarAway ? "true" : undefined}
      style={{ "--sidebar-w": `${width}px` }}
    >
      <header class="shell-top">
        <ErrorBoundary where="menubar">
          <MenuBar />
        </ErrorBoundary>
      </header>
      <PublicRepoBar />
      <ReopenBar />
      <RemoteBanner />
      <div class="shell-main">
        {showSidebar && (
          <>
            {/* Phones: the sidebar is an overlay; the dimmed rest of the window closes it when tapped (CSS shows
                the scrim only there). */}
            <div class="sidebar-scrim" data-testid="sidebar-scrim" onClick={closeOverlay} />
            <aside
              class="sidebar"
              data-testid="sidebar"
              aria-label={t("shell.sidebar.label", "Notes")}
              onClick={(e) => {
                if ((e.target as HTMLElement).closest(".note-open")) closeOverlay();
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape" && !e.defaultPrevented) closeOverlay();
              }}
            >
              <ErrorBoundary where="sidebar">
                <Sidebar groupsHere={groupsLeft} />
              </ErrorBoundary>
              <PaneStack
                slot="left"
                layout={layout}
                className="pane-stack pane-stack--left"
                testid="left-dock"
              >
                {renderPanes(leftPanes)}
              </PaneStack>
            </aside>
            <div
              class="splitter"
              role="separator"
              aria-orientation="vertical"
              aria-label={t("shell.sidebar.resize", "Resize sidebar")}
              aria-valuemin={SIDEBAR_WIDTH.min}
              aria-valuemax={SIDEBAR_WIDTH.max}
              aria-valuenow={width}
              tabIndex={0}
              data-testid="splitter"
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
              onKeyDown={onKeyDown}
            />
          </>
        )}
        <main class="editor-pane" data-testid="editor-pane">
          <ViewBar />
          <div class="editor-split">
            <div class="editor-stage">
              <ErrorBoundary where="editor">
                <EditorPane />
                <BoardPane />
              </ErrorBoundary>
            </div>
            <ErrorBoundary where="views">
              <ViewsPane />
            </ErrorBoundary>
          </div>
          <ErrorBoundary where="ai-bottom">
            <AiPanel at="bottom" />
          </ErrorBoundary>
          <PaneStack
            slot="bottom"
            layout={layout}
            className="pane-stack pane-stack--bottom"
            testid="bottom-dock"
          >
            {renderPanes(bottomPanes)}
          </PaneStack>
        </main>
        <PaneStack slot="right" layout={layout} className="right-dock" testid="right-dock">
          {renderPanes(panesIn(layout, "right"))}
          <ErrorBoundary where="ai-right">
            <AiPanel at="right" />
          </ErrorBoundary>
        </PaneStack>
      </div>
      <ShortcutDialog />
      <AboutDialog />
      <GroupDialog />
      <OriginDialog />
      <ShareDialog />
      <LiveShareHost />
      <UpdateDialog />
      <LabelsDialog />
      <SkillsDialog />
      <SettingsDialog />
      <PairingDialog />
      <ReceiveHost />
      <ManageProfilesDialog />
      <ConnectVaultDialog />
      <ConnectResume />
      <HistoryDialog />
      <RepoHistoryDialog />
      <ConflictDialog />
      <SyncReportDialog />
      <CommandPalette />
      <ToastHost />
      <NotePicker />
      <PrintDialog />
      <LinkTextsDialog />
      <SplitNoteDialog />
      <RepointLinksDialog />
      <AiDialog />
      <AiParamsDialog />
      <DatePicker />
    </div>
  );
}
