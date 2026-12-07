// The chat controller of this window: created while AI is available, gone when it is not. The chats database is opened
// only when a chat is first needed (the Chat tab is shown), never while AI is off. Connects the controller to the app:
// the editor, the notes, the AI runtime, the lock and the channel that tells other tabs of the profile what changed.
import { useEffect, useState } from "preact/hooks";
import { findQuote as findQuoteIn, noteBody, ulid } from "@postapad/core";
import { getBindingStatus } from "../../editor/binding";
import { getActiveEditor } from "../../editor/commands";
import { requestReveal } from "../../editor/reveal";
import { t } from "../../i18n";
import { createNote, getEntry, getText, openNote } from "../../notes/store";
import { optionalGlobal } from "../../optional-env";
import { getPlatform } from "../../platform";
import { names } from "../../profiles/active";
import { setSettings } from "../../settings/store";
import { showToast } from "../../shell/toast";
import { isAgyEnabled } from "../agy-state";
import { aiSettings } from "../gate";
import { openAiParams } from "../params/state";
import { CONTINUE_PROMPT } from "../panel/continue";
import { getAiRuntime } from "../panel/host";
import { setAiPanelVisible } from "../panel/state";
import { contextFor } from "../panel/start";
import { openChatsDb, createIdbChatBackend } from "./db";
import { createChatController, type ChatController, type ChatEnv } from "./controller";
import { emptyChatState, type ChatActions, type ChatViewState } from "./types";
import type { RunLocks } from "./store";

let controller: ChatController | null = null;
const listeners = new Set<() => void>();
const notify = (): void => listeners.forEach((fn) => fn());

export const getChatController = (): ChatController | null => controller;

/** View offsets (line breaks as one character) to offsets into the stored text. */
export function viewToStored(text: string, pos: number): number {
  let v = 0;
  let i = 0;
  while (v < pos && i < text.length) {
    i += text[i] === "\r" && text[i + 1] === "\n" ? 2 : 1;
    v++;
  }
  return i;
}

/** Stored body offset to the offset in the editor's view of the body. */
export function bodyToView(body: string, at: number): number {
  let n = 0;
  for (let i = body.indexOf("\r\n"); i >= 0 && i + 1 < at; i = body.indexOf("\r\n", i + 2)) n++;
  return at - n;
}

const noteTitleOf = (id: string): string => {
  const e = getEntry(id.toUpperCase());
  return e && !e.untitled ? e.title : t("sidebar.untitled", "Untitled");
};

function editable(): { id: string; ed: NonNullable<ReturnType<typeof getActiveEditor>> } | null {
  const ed = getActiveEditor();
  const st = getBindingStatus();
  if (!ed || st.id === null || st.readOnly !== null || ed.isReadOnly()) return null;
  return { id: st.id, ed };
}

export function createAppChatEnv(): ChatEnv {
  return {
    settings: aiSettings,
    platform: () => getPlatform().kind,
    agyEnabled: isAgyEnabled,
    runtime: getAiRuntime,
    contextFor: (providerId, model) => contextFor({ providerId, model }),
    currentNote() {
      const st = getBindingStatus();
      if (st.id === null || !getActiveEditor()) return null;
      return { id: st.id, title: noteTitleOf(st.id), editable: editable() !== null };
    },
    async readBody(noteId) {
      const ed = getActiveEditor();
      const st = getBindingStatus();
      try {
        let text: string;
        if (ed && st.id !== null && st.id.toUpperCase() === noteId.toUpperCase()) {
          await ed.commitComposition(); // a composition in progress is committed first ()
          text = ed.getValue();
        } else text = (await getText(noteId.toUpperCase())).text;
        return { title: noteTitleOf(noteId), body: noteBody(text) };
      } catch {
        return null;
      }
    },
    async insertPoint() {
      const target = editable();
      if (!target) return null;
      await target.ed.commitComposition();
      const text = target.ed.getValue();
      target.ed.focus(); // Alt+Enter and Esc then act on the suggestion
      return {
        noteId: target.id,
        text,
        caret: viewToStored(text, target.ed.getSelection().to),
      };
    },
    saveNote: (title, body, chatId) =>
      createNote(body, {
        ...(title.trim() !== "" ? { title: title.trim() } : {}),
        open: true,
        aiChat: chatId,
      }),
    async openCite(noteId, quote) {
      let rec: { text: string } | null = null;
      try {
        rec = await getText(noteId.toUpperCase());
      } catch {
        /* gone */
      }
      if (!rec) {
        showToast(t("ai.chat.noteGone", "That note is not on this device any more."));
        return;
      }
      const body = noteBody(rec.text);
      const hit = quote === null ? null : findQuoteIn(body, quote);
      const id = noteId.toUpperCase();
      requestReveal({
        id,
        line: 0,
        ...(hit
          ? { range: { from: bodyToView(body, hit.from), to: bodyToView(body, hit.to) } }
          : {}),
      });
      await openNote(id);
    },
    openModelSettings: (providerId, model) => openAiParams(providerId, model),
    say: (text) => showToast(text),
    text: (key) =>
      key === "insertProposed"
        ? t(
            "ai.chat.insertProposed",
            "Check the suggestion in the note. Alt+Enter adds it, Esc leaves it out.",
          )
        : t("ai.chat.openNote", "Open a note to insert into."),
  };
}

const webLocks: RunLocks | undefined = optionalGlobal.navigator?.locks
  ? {
      tryHold: <T>(name: string, fn: () => Promise<T>) =>
        optionalGlobal.navigator!.locks.request(
          name,
          { ifAvailable: true },
          async (lock): Promise<{ ran: true; value: T } | { ran: false }> =>
            lock ? { ran: true, value: await fn() } : { ran: false },
        ) as unknown as Promise<{ ran: true; value: T } | { ran: false }>,
    }
  : undefined;

/** Creates the controller while AI is available; returns the dispose function. */
export function startChatHost(): () => void {
  const n = names();
  const channel =
    typeof BroadcastChannel === "function" ? new BroadcastChannel(n.aiChatsChannel) : null;
  const ctl = createChatController({
    env: createAppChatEnv(),
    openBackend: async () => createIdbChatBackend(await openChatsDb(n.aiChatsDb)),
    lockName: n.aiChatLock,
    ...(webLocks ? { locks: webLocks } : {}),
    announce: (chatId) => channel?.postMessage({ chatId }),
    newId: () => ulid(),
    continuePrompt: CONTINUE_PROMPT,
  });
  if (channel) {
    channel.onmessage = (e: MessageEvent) => {
      const d = e.data as { chatId?: unknown } | null;
      ctl.refresh(typeof d?.chatId === "string" ? d.chatId : null);
    };
  }
  controller = ctl;
  const off = ctl.subscribe(notify);
  notify();
  return () => {
    off();
    channel?.close();
    ctl.dispose();
    if (controller === ctl) controller = null;
    notify();
  };
}

/** The chat state for rendering in the main window; re-renders on every change. */
export function useChatState(): ChatViewState {
  const [, set] = useState(0);
  useEffect(() => {
    const fn = (): void => set((x) => x + 1);
    listeners.add(fn);
    fn();
    return () => void listeners.delete(fn);
  }, []);
  return controller?.getState() ?? emptyChatState();
}

/** Opens the chat the note was saved from (the panel on its Chat tab); says so when it is not on this device. */
export async function openChatFromNote(chatId: string): Promise<void> {
  const ctl = controller;
  if (!ctl) return;
  await ctl.start();
  const s = ctl.store();
  if (!s?.getChat(chatId)) {
    showToast(t("ai.chat.notHere", "This chat is not on this device."));
    return;
  }
  setSettings({ aiPanelTab: "chat" });
  setAiPanelVisible(true);
  ctl.view(chatId);
}

export const chatActions = (): ChatActions | null => controller;
