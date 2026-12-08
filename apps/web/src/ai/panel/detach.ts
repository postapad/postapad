// Main-window side of the AI panel's own window. The jobs and providers stay here (one owner); the window shows a copy
// and sends the user's clicks back, which run here through the same actions as the docked panel.
//
// The window holds the Web Lock `aiPanelLock` while it lives, so the lock is the truth about "open" (as for note
// windows): this window follows it, and the wait ends exactly when the window is gone, closed or crashed. Then the
// panel docks back where it was. After this window reloads it finds the lock held, follows it again and sends the
// full job list; before it goes away it tells the window to wait. Nothing is polled and no timer orders anything.
import type { AiJob, AiPanelPosition } from "@postapad/core";
import { isJobFinished, serializeSkillFile } from "@postapad/core";
import { t } from "../../i18n";
import { getPlatform } from "../../platform";
import { names } from "../../profiles/active";
import { getSettings, setSettings } from "../../settings/store";
import { showToast } from "../../shell/toast";
import { onWindowsMessage, postWindows } from "../../windows/channel";
import { createPaneHost, paneWindowAvailable } from "../../windows/pane-host";
import { isAiAvailableNow } from "../gate";
import { cancelAllJobs, clearFinishedJobs, mainPanelActions, noteTitleHere } from "./actions";
import {
  AI_WINDOW_SIZE,
  aiPanelWindowUrl,
  jobsChange,
  noteIdsOf,
  type AiPanelAction,
  type AiPanelMessage,
} from "./detach-protocol";
import { getSkillRegistry } from "../skills/store";
import { getAiJobs, getAiRuntime, subscribeAiHost } from "./host";
import { getChatController } from "../chat/host";
import { toWireState, type ChatCall } from "../chat/protocol";
import { dreamActions, dreamView, subscribeDream } from "../dream/controller";
import { runDreamCall, type DreamCall } from "../dream/protocol";
import { dockedAgain, moveTo } from "./placement";
import {
  isAiPanelWindowOpen,
  openAiDialog,
  setAiPanelVisible,
  setAiPanelWindowOpen,
} from "./state";

const post = (msg: AiPanelMessage): void => postWindows({ type: "ai-panel", msg });

let rev = 0;
let chatRev = 0;
let chatOff: (() => void) | null = null;
let dreamRev = 0;
let dreamOff: (() => void) | null = null;
const lastSent = new Map<string, AiJob>();

/** The panel's own window needs real windows (a desktop pointer) and Web Locks, like note windows. */
export const aiPanelWindowAvailable = (): boolean => paneWindowAvailable();

function sendJobs(full: boolean): void {
  if (!isAiPanelWindowOpen()) return;
  const jobs = getAiJobs();
  const { order, changed } = jobsChange(jobs, lastSent, full);
  rev = full ? 1 : rev + 1;
  const runtime = getAiRuntime();
  const unseen = jobs
    .filter((j) => isJobFinished(j) && !runtime?.jobs.isSeen(j.id))
    .map((j) => j.id);
  const titles: Record<string, string> = {};
  for (const j of jobs)
    for (const id of noteIdsOf(j)) {
      const title = noteTitleHere(id);
      if (title !== null) titles[id] = title;
    }
  post({ kind: "jobs", rev, full, order, changed, unseen, titles });
}

/** Sends the user's skill files (edited built-ins and own skills) to the panel window, which only reads them. */
function sendSkills(): void {
  const files = getSkillRegistry()
    .listSkills()
    .filter((e) => e.source !== "builtin")
    .map((e) => ({ id: e.skill.id, text: serializeSkillFile(e.skill) }));
  post({ kind: "skills", files });
}

/** Sends the chat view state to the panel window (a whole snapshot). */
function sendChats(full: boolean): void {
  if (full) cancelChatFrame();
  else if (chatFrame !== null) return; // one snapshot per frame: the pending one reads the newest state
  if (!isAiPanelWindowOpen()) return;
  const ctl = getChatController();
  if (!ctl) return;
  if (full) {
    postChats(ctl, true);
    return;
  }
  const go = (): void => {
    cancelChatFrame();
    const c = getChatController();
    if (c && isAiPanelWindowOpen()) postChats(c, false);
  };
  // A hidden main window gets no animation frames: the timer sends it anyway.
  const timer = setTimeout(go, 100);
  const frame = typeof requestAnimationFrame === "function" ? requestAnimationFrame(go) : null;
  chatFrame = { timer, frame };
}

let chatFrame: { timer: ReturnType<typeof setTimeout>; frame: number | null } | null = null;
function cancelChatFrame(): void {
  if (!chatFrame) return;
  clearTimeout(chatFrame.timer);
  if (chatFrame.frame !== null && typeof cancelAnimationFrame === "function")
    cancelAnimationFrame(chatFrame.frame);
  chatFrame = null;
}
function postChats(ctl: NonNullable<ReturnType<typeof getChatController>>, full: boolean): void {
  chatRev = full ? 1 : chatRev + 1;
  post({ kind: "chats", rev: chatRev, full, state: toWireState(ctl.getState()) });
}

/** Follows the controller while the window lives, so the chat tab there stays current. */
function followChats(): void {
  chatOff?.();
  chatOff = getChatController()?.subscribe(() => sendChats(false)) ?? null;
}

function runChat(id: number, c: ChatCall): void {
  const ctl = getChatController();
  const reply = post;
  if (!ctl) {
    // A call that waits for an answer never hangs: AI is off or the chats are not there.
    const none = {
      send: { kind: "send", result: { ok: false, reason: "unavailable" } },
      insert: { kind: "insert", result: "failed" },
      save: { kind: "save", noteId: null },
      sent: { kind: "sent", text: null },
    } as const;
    if (c.call === "send" || c.call === "insert" || c.call === "save" || c.call === "sent")
      reply({ kind: "chat-reply", id, reply: none[c.call] });
    return;
  }
  switch (c.call) {
    case "start":
      void ctl.start().then(() => {
        followChats();
        sendChats(true);
      });
      return;
    case "view":
      ctl.view(c.chatId);
      return;
    case "new-chat":
      ctl.newChat();
      return;
    case "send":
      void ctl
        .send(c.chatId, c.text, c.web)
        .then((result) => reply({ kind: "chat-reply", id, reply: { kind: "send", result } }));
      return;
    case "sent":
      void ctl
        .loadSent(c.chatId, c.seq)
        .then((text) => reply({ kind: "chat-reply", id, reply: { kind: "sent", text } }));
      return;
    case "insert":
      void ctl
        .insert(c.chatId, c.seq)
        .then((result) => reply({ kind: "chat-reply", id, reply: { kind: "insert", result } }));
      return;
    case "save":
      void ctl
        .save(c.chatId, c.title, c.body)
        .then((noteId) => reply({ kind: "chat-reply", id, reply: { kind: "save", noteId } }));
      return;
    case "stop":
      ctl.stop(c.chatId);
      return;
    case "retry":
      ctl.retry(c.chatId, c.seq);
      return;
    case "continue":
      ctl.continueAnswer(c.chatId, c.seq);
      return;
    case "attach":
      ctl.attach(c.chatId);
      return;
    case "unattach":
      ctl.unattach(c.chatId, c.noteId);
      return;
    case "target":
      ctl.setTarget(c.chatId, c.providerId, c.model);
      return;
    case "explore":
      ctl.setExplore(c.chatId, c.on);
      return;
    case "rename":
      ctl.rename(c.chatId, c.title);
      return;
    case "trash":
      ctl.trash(c.chatId);
      return;
    case "restore":
      ctl.restore(c.chatId);
      return;
    case "purge":
      ctl.purge(c.chatId);
      return;
    case "empty-trash":
      ctl.emptyTrash();
      return;
    case "cite":
      ctl.openCite(c.noteId, c.quote);
      return;
    case "models":
      ctl.loadModels(c.providerId);
      return;
    case "model-settings":
      ctl.openModelSettings(c.providerId, c.model);
      window.focus();
      return;
    case "summary-start":
      ctl.summaryStart(c.chatId);
      return;
    case "summary-stop":
      ctl.summaryStop();
      return;
    case "summary-close":
      ctl.summaryClose();
      return;
  }
}

/** Sends what the Ideas tab shows to the panel window (a whole snapshot; Dreaming changes rarely). */
function sendDream(full: boolean): void {
  if (!isAiPanelWindowOpen() || !getSettings().ai.dream.enabled) return;
  dreamRev = full ? 1 : dreamRev + 1;
  post({ kind: "dream", rev: dreamRev, full, view: dreamView() });
}

/** An Ideas tab intent from the panel window. This window carries it out: it owns Dreaming and every write. */
function runDream(c: DreamCall): void {
  // Dreaming off: no proposals database is opened and nothing runs, whatever the window asks.
  if (!getSettings().ai.dream.enabled) return;
  if (c.call === "start") {
    // The tab was shown (again, after either window reloaded): follow the controller and start over with a full copy.
    dreamOff?.();
    dreamOff = subscribeDream(() => sendDream(false));
    sendDream(true);
  }
  runDreamCall(dreamActions, c);
  if (c.call === "open") window.focus();
}

function say(text: string): void {
  showToast(text);
  post({ kind: "toast", text });
}

function run(a: AiPanelAction): void {
  const act = mainPanelActions(say);
  switch (a.act) {
    case "accept":
      act.accept(a.jobId);
      break;
    case "accept-title":
      act.acceptTitle(a.jobId, a.title);
      break;
    case "open-params":
      act.openParams(a.jobId, a.field, a.model);
      break;
    case "continue":
      act.continueJob(a.jobId);
      break;
    case "reject":
      act.reject(a.jobId);
      break;
    case "cancel":
      act.cancel(a.jobId);
      break;
    case "retry":
      act.retry(a.jobId);
      break;
    case "remove":
      act.remove(a.jobId);
      break;
    case "run-plain":
      act.runPlain(a.jobId);
      break;
    case "chat":
      runChat(a.id, a.call);
      break;
    case "dream":
      runDream(a.call);
      break;
    case "seen":
      for (const id of a.jobIds) getAiRuntime()?.jobs.markSeen(id);
      break;
    case "ask":
      openAiDialog({ kind: "prompt" });
      window.focus();
      break;
    case "cancel-all":
      cancelAllJobs();
      break;
    case "clear-finished":
      clearFinishedJobs();
      break;
  }
}

function onMessage(m: AiPanelMessage): void {
  if (m.kind === "hello") {
    if (!isAiAvailableNow()) {
      post({ kind: "close" }); // AI was turned off while the window waited
      return;
    }
    // A window that says hello holds its lock: the panel lives there (also after that window reloaded).
    if (getSettings().aiPanelPosition !== "window") setSettings(moveTo("window"));
    host.hello();
  } else if (m.kind === "action") {
    if (isAiPanelWindowOpen() && isAiAvailableNow()) run(m.action);
  }
}

/** The window is open: mark it, and send the whole job list and chat state. */
function onOpen(): void {
  setAiPanelWindowOpen(true);
  sendJobs(true);
  sendSkills();
  followChats();
  sendChats(true);
}

const host = createPaneHost({
  lockName: () => names().aiPanelLock,
  windowName: () => names().aiPanelWindowName,
  url: aiPanelWindowUrl,
  size: AI_WINDOW_SIZE,
  onOpen,
  onEnded() {
    chatOff?.();
    chatOff = null;
    dreamOff?.();
    dreamOff = null;
  },
  onClosedByWindow() {
    // Closed by the user (its close button or "Attach back"), or it crashed: dock back where it was, shown.
    setAiPanelWindowOpen(false);
    const patch = dockedAgain(getSettings());
    if (patch) setSettings(patch);
    setAiPanelVisible(true);
  },
  onAbsentAtStart() {
    // The window did not survive (the app was closed): the panel is docked again.
    const patch = dockedAgain(getSettings());
    if (patch) setSettings(patch);
  },
  onFoundAtStart(h) {
    if (isAiAvailableNow()) h.follow();
    else post({ kind: "close" });
  },
  isOpen: isAiPanelWindowOpen,
  postGone: () => post({ kind: "main-gone" }),
});

let started = false;
/** Main window start: find a window that is already open (this window reloaded) and answer the panel window. */
export function startAiPanelDetach(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  onWindowsMessage((m) => {
    if (m.type === "ai-panel") onMessage(m.msg);
  });
  subscribeAiHost(() => sendJobs(false));
  getSkillRegistry().onChange(() => {
    if (isAiPanelWindowOpen()) sendSkills();
  });
  host.start();
}

/** Asks the panel's window to close and docks the panel now; `show` says whether the docked panel shows. */
export function closeAiPanelWindow(show: boolean): void {
  if (!isAiPanelWindowOpen()) return;
  host.markClosing();
  const patch = dockedAgain(getSettings());
  if (patch) setSettings(patch);
  setAiPanelWindowOpen(false);
  setAiPanelVisible(show);
  post({ kind: "close" });
}

/**
 * Moves the panel: under the editor, to the right column, or into its own window. Call it straight from the click
 * or key handler (the window can only be opened there).
 */
export function moveAiPanel(to: AiPanelPosition): void {
  if (to === "window") {
    if (isAiPanelWindowOpen()) {
      post({ kind: "focus" });
      host.focus();
      return;
    }
    if (!aiPanelWindowAvailable() || !host.open()) {
      showToast(
        getPlatform().desktop
          ? // An installer from before this window existed refuses it.
            t("ai.window.oldShell", "Update the desktop app to open the AI panel in a window.")
          : t("ai.window.blocked", "Allow pop-ups for this site to open the AI panel in a window."),
        undefined,
        5000,
      );
      return;
    }
    setSettings(moveTo("window"));
    return;
  }
  setSettings(moveTo(to));
  if (isAiPanelWindowOpen()) closeAiPanelWindow(true);
  else setAiPanelVisible(true);
}

/** Test hook: forget the module state. */
export function resetAiPanelDetachForTests(): void {
  started = false;
  host.reset();
  rev = 0;
  chatRev = 0;
  cancelChatFrame();
  chatOff = null;
  dreamOff?.();
  dreamOff = null;
  dreamRev = 0;
  lastSent.clear();
}
