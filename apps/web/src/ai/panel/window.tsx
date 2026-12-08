// The AI panel in a window of its own (`?view=ai`). It shows the main window's jobs (the main window keeps running
// them: one owner) and sends every click back there; accepting a suggestion therefore applies in the main window,
// with its stale check, IME commit and one undo step. It holds the Web Lock `aiPanelLock` while it lives, which is
// how the main window knows it is open. When the main window reloads, this window waits and takes the new main
// window's full job list. Closing it, or "Attach back", docks the panel in the main window again.
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { isJobFinished, type AiJob } from "@postapad/core";
import { registerBuiltinCommands } from "../../commands/builtin";
import { installShortcutLayer } from "../../commands/listener";
import { startFrameLock } from "../../embeds/frame-lock";
import { t, useLang } from "../../i18n";
import { names } from "../../profiles/active";
import { windowTitle } from "../../profiles/view";
import { reportBooted } from "../../desktop/update";
import { getPlatform } from "../../platform";
import { startSettingsEffects } from "../../settings";
import { showToast, ToastHost } from "../../shell/toast";
import { onWindowsMessage, postWindows } from "../../windows/channel";
import { holdPaneLock } from "../../windows/pane-host";
import { getSkillRegistry, setRemoteSkillFiles } from "../skills/store";
import type { AiPanelActions } from "./actions";
import { AiPanelBody, RunningCount } from "./view";
import { ChatTab } from "../chat/ChatTab";
import { PanelTabs } from "../chat/PanelTabs";
import {
  applyChatsUpdate,
  emptyChatsCopy,
  type ChatCall,
  type ChatReply,
  type ChatsCopy,
} from "../chat/protocol";
import { emptyChatState, type ChatActions } from "../chat/types";
import { IdeasTab } from "../dream/IdeasTab";
import {
  applyDreamUpdate,
  emptyDreamCopy,
  emptyDreamView,
  type DreamActions,
  type DreamCall,
  type DreamCopy,
} from "../dream/protocol";
import { getSettings, setSettings, subscribeSettings } from "../../settings/store";
import {
  applyJobsUpdate,
  emptyJobsCopy,
  type AiPanelAction,
  type AiPanelMessage,
  type JobsCopy,
} from "./detach-protocol";
import "../../windows/windows.css";
import "./ai-panel.css";

/** "connecting": no answer from the main window yet; "waiting": it went away (reload or close). */
type Link = "connecting" | "live" | "waiting";

interface WindowState {
  link: Link;
  copy: JobsCopy;
  unseen: ReadonlySet<string>;
  titles: Readonly<Record<string, string>>;
}

let chats: ChatsCopy = emptyChatsCopy();
let dream: DreamCopy = emptyDreamCopy();
let chatCallId = 0;
const chatWaits = new Map<number, (r: ChatReply | null) => void>();

/** One chat call; resolves with the main window's answer, or null when the main window went away. */
function ask(call: ChatCall): Promise<ChatReply | null> {
  const id = ++chatCallId;
  return new Promise((resolve) => {
    chatWaits.set(id, resolve);
    send({ act: "chat", id, call });
  });
}
const tell = (call: ChatCall): void => {
  send({ act: "chat", id: ++chatCallId, call });
};

const chatActions: ChatActions = {
  view: (chatId) => tell({ call: "view", chatId }),
  newChat: () => tell({ call: "new-chat" }),
  send: async (chatId, text, web) => {
    const r = await ask({ call: "send", chatId, text, ...(web ? { web: true } : {}) });
    return r?.kind === "send" ? r.result : { ok: false, reason: "failed" };
  },
  stop: (chatId) => tell({ call: "stop", chatId }),
  retry: (chatId, seq) => tell({ call: "retry", chatId, seq }),
  continueAnswer: (chatId, seq) => tell({ call: "continue", chatId, seq }),
  attach: (chatId) => tell({ call: "attach", chatId }),
  unattach: (chatId, noteId) => tell({ call: "unattach", chatId, noteId }),
  insert: async (chatId, seq) => {
    const r = await ask({ call: "insert", chatId, seq });
    return r?.kind === "insert" ? r.result : "failed";
  },
  loadSent: async (chatId, seq) => {
    const r = await ask({ call: "sent", chatId, seq });
    return r?.kind === "sent" ? r.text : null;
  },
  setTarget: (chatId, providerId, model) => tell({ call: "target", chatId, providerId, model }),
  setExplore: (chatId, on) => tell({ call: "explore", chatId, on }),
  rename: (chatId, title) => tell({ call: "rename", chatId, title }),
  trash: (chatId) => tell({ call: "trash", chatId }),
  restore: (chatId) => tell({ call: "restore", chatId }),
  purge: (chatId) => tell({ call: "purge", chatId }),
  emptyTrash: () => tell({ call: "empty-trash" }),
  openCite: (noteId, quote) => {
    tell({ call: "cite", noteId, quote });
    focusMain(); // the note opens in the main window
  },
  loadModels: (providerId) => tell({ call: "models", providerId }),
  openModelSettings: (providerId, model) => {
    tell({ call: "model-settings", providerId, model });
    focusMain();
  },
  summaryStart: (chatId) => tell({ call: "summary-start", chatId }),
  summaryStop: () => tell({ call: "summary-stop" }),
  summaryClose: () => tell({ call: "summary-close" }),
  save: async (chatId, title, body) => {
    const r = await ask({ call: "save", chatId, title, body });
    return r?.kind === "save" ? r.noteId : null;
  },
};

// The Ideas tab here is a mirror: every click is an intent the main window carries out (it owns every write).
const tellDream = (call: DreamCall): void => send({ act: "dream", call });
const dreamWindowActions: DreamActions = {
  start: () => tellDream({ call: "start" }),
  setOptions: (options) => tellDream({ call: "options", options }),
  prepare: () => tellDream({ call: "prepare" }),
  run: () => tellDream({ call: "run" }),
  cancelPreview: () => tellDream({ call: "cancel-preview" }),
  stop: () => tellDream({ call: "stop" }),
  closeReport: () => tellDream({ call: "close-report" }),
  card: (call, fingerprint) => tellDream({ call, fingerprint }),
  open: (span) => {
    tellDream({ call: "open", span });
    focusMain(); // the note opens in the main window
  },
};

let state: WindowState = {
  link: "connecting",
  copy: emptyJobsCopy(),
  unseen: new Set(),
  titles: {},
};
const listeners = new Set<() => void>();
const set = (patch: Partial<WindowState>): void => {
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn());
};

const post = (msg: AiPanelMessage): void => postWindows({ type: "ai-panel", msg });
const send = (action: AiPanelAction): void => post({ kind: "action", action });

function onMessage(m: AiPanelMessage): void {
  switch (m.kind) {
    case "jobs": {
      const next = applyJobsUpdate(state.copy, m);
      if (next === "resync") {
        post({ kind: "hello" }); // a missed update: ask for the whole list again
        return;
      }
      set({ link: "live", copy: next, unseen: new Set(m.unseen), titles: m.titles });
      return;
    }
    case "chats": {
      const next = applyChatsUpdate(chats, m);
      if (next) {
        chats = next;
        set({ link: "live" });
      }
      return;
    }
    case "dream": {
      const next = applyDreamUpdate(dream, m);
      if (next) {
        dream = next;
        set({ link: "live" });
      }
      return;
    }
    case "chat-reply": {
      const wait = chatWaits.get(m.id);
      chatWaits.delete(m.id);
      wait?.(m.reply);
      return;
    }
    case "skills":
      void setRemoteSkillFiles(m.files).then(() => set({})); // the cards show the new names
      return;
    case "toast":
      showToast(m.text);
      return;
    case "main-gone":
      for (const w of chatWaits.values()) w(null);
      chatWaits.clear();
      set({ link: "waiting" });
      return;
    case "close":
      window.close();
      return;
    case "focus":
      window.focus();
      return;
    default:
      return; // messages for the main window
  }
}

function focusMain(): void {
  try {
    (window.opener as Window | null)?.focus();
  } catch {
    /* no opener (the main window reloaded): it brings itself forward */
  }
}

const actions: AiPanelActions = {
  accept: (jobId) => send({ act: "accept", jobId }),
  acceptTitle: (jobId, title) => send({ act: "accept-title", jobId, title }),
  continueJob: (jobId) => send({ act: "continue", jobId }),
  openParams: (jobId, field, model) => {
    send({ act: "open-params", jobId, field, model });
    focusMain(); // the dialog opens in the main window
  },
  reject: (jobId) => send({ act: "reject", jobId }),
  cancel: (jobId) => send({ act: "cancel", jobId }),
  retry: (jobId) => send({ act: "retry", jobId }),
  remove: (jobId) => send({ act: "remove", jobId }),
  runPlain: (jobId) => send({ act: "run-plain", jobId }),
  ask: () => {
    send({ act: "ask" });
    // The prompt opens in the main window (it reads that window's note); bring it forward while this is a click.
    focusMain();
  },
  noteTitle: (id) => state.titles[id.toUpperCase()] ?? state.titles[id] ?? null,
};

function useWindowState(): WindowState {
  const [, bump] = useState(0);
  useEffect(() => {
    const fn = (): void => bump((n) => n + 1);
    listeners.add(fn);
    fn(); // a message that arrived between the first render and this subscription
    return () => void listeners.delete(fn);
  }, []);
  return state;
}

function WindowTabs({
  jobs,
  unseen,
  live,
}: {
  jobs: AiJob[];
  unseen: ReadonlySet<string>;
  live: boolean;
}) {
  const [, bump] = useState(0);
  useEffect(() => subscribeSettings(() => bump((n) => n + 1)), []);
  const dreamOn = getSettings().ai.dream.enabled;
  const chosen = getSettings().aiPanelTab;
  const tab = chosen === "ideas" && !dreamOn ? "tasks" : chosen;
  // The chat's and the ideas' data come from the main window; ask for it when the tab is shown and the link is up
  // (again after either window reloaded: the link goes live anew).
  useEffect(() => {
    if (tab === "chat" && live) tell({ call: "start" });
    if (tab === "ideas" && live) dreamWindowActions.start();
  }, [tab, live]);
  const chat = chats.state ?? emptyChatState();
  return (
    <>
      <PanelTabs
        tab={tab}
        onSelect={(k) => setSettings({ aiPanelTab: k })}
        badges={{
          tasks: jobs.filter((j) => !isJobFinished(j)).length,
          chat: chat.open?.answering ? 1 : 0,
          ideas: 0,
        }}
        hide={dreamOn ? [] : ["ideas"]}
      />
      {tab === "chat" ? (
        <ChatTab state={chat} act={chatActions} disabled={!live} />
      ) : tab === "ideas" ? (
        <IdeasTab
          view={dream.view ?? emptyDreamView()}
          act={dreamWindowActions}
          disabled={!live || dream.view === null}
        />
      ) : (
        <AiPanelBody jobs={jobs} unseen={unseen} act={actions} disabled={!live} />
      )}
    </>
  );
}

export function AiPanelWindow() {
  useLang();
  const s = useWindowState();
  const jobs: AiJob[] = [...s.copy.jobs].sort((a, b) => b.seq - a.seq);
  const unseen = s.unseen;
  const live = s.link === "live";
  useEffect(() => {
    document.title = windowTitle(t("ai.window.title", "AI panel"));
  });
  // What this window showed is seen; the main window forgets the "New" mark.
  useEffect(() => {
    if (!live) return;
    const shown = jobs.filter((j) => unseen.has(j.id) && isJobFinished(j)).map((j) => j.id);
    if (shown.length > 0) send({ act: "seen", jobIds: shown });
  });
  const status =
    s.link === "connecting"
      ? t("ai.window.connecting", "Connecting to the main window…")
      : s.link === "waiting"
        ? t(
            "ai.window.waiting",
            "The main window is closed or reloading. The panel reconnects when it is back.",
          )
        : null;
  return (
    <div class="ai-window" data-testid="ai-window" data-state={s.link}>
      <header class="win-bar" data-testid="win-bar">
        <h1 class="win-title" data-testid="win-title">
          {t("ai.panel.title", "AI")}
        </h1>
        <RunningCount jobs={jobs} />
        <div class="win-actions">
          <button
            type="button"
            class="btn btn--sm"
            data-testid="ai-ask"
            disabled={!live}
            onClick={() => actions.ask()}
          >
            {t("ai.panel.ask", "Ask AI...")}
          </button>
          <button
            type="button"
            class="btn btn--ghost btn--sm"
            data-testid="ai-attach"
            title={t("ai.window.attachHint", "Put the AI panel back in the main window")}
            onClick={() => window.close()}
          >
            {t("ai.window.attach", "Attach back")}
          </button>
        </div>
      </header>
      {status !== null && (
        <p class="win-status" role="status" data-testid="win-status">
          {status}
        </p>
      )}
      <section
        class="ai-panel ai-panel--window"
        data-testid="ai-panel"
        data-place="window"
        aria-label={t("ai.panel.title", "AI")}
      >
        <WindowTabs jobs={jobs} unseen={unseen} live={live} />
      </section>
      <ToastHost />
    </div>
  );
}

/** Entry of the AI panel window: settings effects (theme, language, size), the zoom keys, the lock and the view. */
export function startAiPanelWindow(root: HTMLElement): void {
  startFrameLock();
  startSettingsEffects();
  registerBuiltinCommands();
  installShortcutLayer();
  onWindowsMessage((m) => {
    if (m.type === "ai-panel") onMessage(m.msg);
  });
  // Browser tests (VITE_E2E=1 builds) read the name this window gives a skill id.
  if (import.meta.env.VITE_E2E)
    (
      globalThis as unknown as { __postapadPanelSkillName: (id: string) => string | null }
    ).__postapadPanelSkillName = (id) => getSkillRegistry().getSkill(id)?.skill.name ?? null;
  render(<AiPanelWindow />, root);
  reportBooted(getPlatform().desktop);
  // Held until this page goes away: the main window follows it to know the window is open. Once it is ours, say hello.
  holdPaneLock(names().aiPanelLock, () => post({ kind: "hello" }));
}
