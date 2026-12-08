// The docked AI panel: under the editor or in a column at the right of the editor (placement.ts); the panel's own
// window is window.tsx. It renders nothing while AI is unavailable (AI stays invisible until configured) or the panel
// is hidden. One card per job (view.tsx): status, the streamed text, collapsed reasoning, "What was sent" (the exact
// request, never a key) and cancel / retry / remove. A finished job is marked seen once the panel shows it.
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { AI_PANEL_WIDTH, isJobFinished, type AiJob, type AiPanelPosition } from "@postapad/core";
import { t, useLang } from "../../i18n";
import { Icon } from "../../icons/Icon";
import { getSettings, setSettings, subscribeSettings } from "../../settings/store";
import { useAiAvailable } from "../gate";
import { mainPanelActions, type AiPanelActions } from "./actions";
import { AiPanelBody, MovePanelMenu, RunningCount } from "./view";
import { aiPanelWindowAvailable, moveAiPanel } from "./detach";
import { getAiRuntime, useAiJobs } from "./host";
import { ChatTab } from "../chat/ChatTab";
import { PanelTabs } from "../chat/PanelTabs";
import { DockedIdeasTab } from "../dream/IdeasTab";
import { getChatController, useChatState } from "../chat/host";
import {
  fitAiPanelWidth,
  maxAiPanelWidth,
  placeInMain,
  widthAfterKey,
  type MainPlace,
} from "./placement";
import {
  isAiPanelVisible,
  isAiPanelWindowOpen,
  setAiPanelVisible,
  subscribeAiPanel,
} from "./state";
import "./ai-panel.css";

function useTick(subscribe: (fn: () => void) => () => void): void {
  const [, set] = useState(0);
  useEffect(() => {
    const fn = (): void => set((n) => n + 1);
    const off = subscribe(fn);
    fn(); // a change between the first render and this subscription
    return off;
  }, [subscribe]);
}

function PanelHead({
  jobs,
  act,
  current,
  extra,
}: {
  jobs: readonly AiJob[];
  act: AiPanelActions;
  current: AiPanelPosition;
  extra?: ComponentChildren;
}) {
  return (
    <div class="ai-head">
      <h2 class="ai-title">{t("ai.panel.title", "AI")}</h2>
      <RunningCount jobs={jobs} />
      <span class="ai-spacer" />
      <button type="button" class="btn btn--sm" data-testid="ai-ask" onClick={() => act.ask()}>
        {t("ai.panel.ask", "Ask AI...")}
      </button>
      <MovePanelMenu
        current={current}
        onMove={moveAiPanel}
        windowOk={aiPanelWindowAvailable()}
        rightOk={!isNarrow()}
      />
      {extra}
    </div>
  );
}

/** The Chat tab of the docked panel: the controller of this window is both the state and the actions. */
function DockedChat() {
  const state = useChatState();
  const ctl = getChatController();
  useEffect(() => {
    void ctl?.start();
  }, [ctl]);
  if (!ctl) return null;
  return <ChatTab state={state} act={ctl} />;
}

/** The tabs and the body of the one that is selected (settings: `aiPanelTab`). */
function PanelContent({
  list,
  unseen,
  act,
}: {
  list: readonly AiJob[];
  unseen: ReadonlySet<string>;
  act: AiPanelActions;
}) {
  useTick(subscribeSettings);
  const chat = useChatState();
  const dreamOn = getSettings().ai.dream.enabled;
  const tab = getSettings().aiPanelTab === "ideas" && !dreamOn ? "tasks" : getSettings().aiPanelTab;
  return (
    <>
      <PanelTabs
        tab={tab}
        onSelect={(k) => setSettings({ aiPanelTab: k })}
        badges={{
          tasks: list.filter((j) => !isJobFinished(j)).length,
          chat: chat.open?.answering ? 1 : 0,
          ideas: 0,
        }}
        hide={dreamOn ? [] : ["ideas"]}
      />
      {tab === "chat" ? (
        <DockedChat />
      ) : tab === "ideas" ? (
        <DockedIdeasTab />
      ) : (
        <AiPanelBody jobs={list} unseen={unseen} act={act} />
      )}
    </>
  );
}

/** Keep in sync with the narrow-window breakpoint in shell.css. */
const NARROW = "(max-width: 700px)";
const isNarrow = (): boolean =>
  typeof matchMedia === "function" ? matchMedia(NARROW).matches : false;
function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(isNarrow);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const list = matchMedia(NARROW);
    const fn = (): void => setNarrow(list.matches);
    list.addEventListener("change", fn);
    fn();
    return () => list.removeEventListener("change", fn);
  }, []);
  return narrow;
}

/** Where the main window draws the panel now (re-renders on settings, window and breakpoint changes). */
export function useMainPlace(): MainPlace {
  useTick(subscribeAiPanel);
  useTick(subscribeSettings);
  const narrow = useNarrow();
  const s = getSettings();
  return placeInMain({
    position: s.aiPanelPosition,
    dock: s.aiPanelDock,
    narrow,
    windowOpen: isAiPanelWindowOpen(),
  });
}

/** The docked panel; `at` is the place the shell renders it in, and it shows only when that is the current place. */
export function AiPanel({ at }: { at: "bottom" | "right" }) {
  useLang();
  const available = useAiAvailable();
  useTick(subscribeAiPanel);
  const place = useMainPlace();
  const list = useAiJobs();
  const jobs = getAiRuntime()?.jobs;
  // Computed before the effect below marks them: the card shows "New" for exactly one render.
  const unseen = new Set(
    list.filter((j) => isJobFinished(j) && !jobs?.isSeen(j.id)).map((j) => j.id),
  );
  const shown = available && isAiPanelVisible() && place === at;
  useEffect(() => {
    if (!shown) return;
    for (const id of unseen) jobs?.markSeen(id);
  });
  if (!shown) return null;
  const act = mainPanelActions();
  const panel = (
    <section
      class={`ai-panel ai-panel--${at}`}
      data-testid="ai-panel"
      data-place={at}
      aria-label={t("ai.panel.title", "AI")}
    >
      <PanelHead
        jobs={list}
        act={act}
        current={at}
        extra={
          <button
            type="button"
            class="btn btn--sm btn--ghost btn--icon"
            data-testid="ai-close"
            aria-label={t("ai.panel.close", "Close AI panel")}
            title={t("ai.panel.close", "Close AI panel")}
            onClick={() => setAiPanelVisible(false)}
          >
            <Icon name="close" />
          </button>
        }
      />
      <PanelContent list={list} unseen={unseen} act={act} />
    </section>
  );
  return at === "right" ? <AiSideColumn>{panel}</AiSideColumn> : panel;
}

/** The right column: a splitter on its left edge (drag or arrow keys) and the panel at the remembered width. */
function AiSideColumn({ children }: { children: ComponentChildren }) {
  const [drag, setDrag] = useState<number | null>(null);
  const startRef = useRef<{ x: number; w: number; zoom: number; room: number } | null>(null);
  // The width of the drag so far. The release handler may run before the render that follows the last move.
  const dragRef = useRef<number | null>(null);
  const splitRef = useRef<HTMLDivElement>(null);
  const room = (): number =>
    splitRef.current?.closest(".shell-main")?.clientWidth ?? window.innerWidth;
  const saved = getSettings().aiPanelWidth;
  const width = drag ?? fitAiPanelWidth(saved, room());

  const onPointerDown = (e: PointerEvent) => {
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const zoom = parseFloat(document.documentElement.style.getPropertyValue("--ui-scale")) || 1;
    startRef.current = { x: e.clientX, w: width, zoom, room: room() };
    e.preventDefault();
  };
  const onPointerMove = (e: PointerEvent) => {
    const st = startRef.current;
    // The splitter is on the left edge: moving it left widens the column. Pointer px -> layout px.
    if (!st) return;
    dragRef.current = fitAiPanelWidth(st.w - (e.clientX - st.x) / st.zoom, st.room);
    setDrag(dragRef.current);
  };
  const onPointerUp = () => {
    if (startRef.current && dragRef.current !== null)
      setSettings({ aiPanelWidth: dragRef.current });
    startRef.current = null;
    dragRef.current = null;
    setDrag(null);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const next = widthAfterKey(e.key, width, room());
    if (next === null) return;
    e.preventDefault();
    setSettings({ aiPanelWidth: next });
  };
  // The dock around the panel takes the panel's width (ai-panel.css); it goes back to its own when the panel leaves.
  useEffect(() => {
    const dock = splitRef.current?.parentElement;
    dock?.style.setProperty("--dock-w", `${width}px`);
    return () => dock?.style.removeProperty("--dock-w");
  }, [width]);
  return (
    <>
      <div
        ref={splitRef}
        class="ai-splitter"
        role="separator"
        aria-orientation="vertical"
        aria-label={t("ai.panel.resize", "Resize AI panel")}
        aria-valuemin={AI_PANEL_WIDTH.min}
        aria-valuemax={maxAiPanelWidth(room())}
        aria-valuenow={width}
        tabIndex={0}
        data-testid="ai-splitter"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onKeyDown={onKeyDown}
      />
      <div class="ai-side" data-testid="ai-side">
        {children}
      </div>
    </>
  );
}
