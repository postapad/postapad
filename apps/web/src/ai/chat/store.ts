// The chats of this window's profile. This store is the one writer of the chats database in a window: every write is
// one backend transaction, `seq` is assigned inside it (`chat.lastSeq + 1`), and a message is shown as saved only after
// that transaction resolved. A chat runs one request at a time, behind a Web Lock, so a second tab cannot answer the
// same chat. Nothing is deleted implicitly: delete moves a chat to "Deleted chats"; only Delete forever / Empty
// remove records. No timer orders anything.
import {
  CHAT_LIMITS,
  CHAT_RECORD_VERSION,
  chatTitleFrom,
  type AiChat,
  type AiChatAttachment,
  type AiChatMessage,
} from "@postapad/core";
import type { ChatBackend, ChatTx } from "./backend";

/** Runs `fn` while holding the named lock, or says it is held elsewhere (the web: `navigator.locks`). */
export interface RunLocks {
  tryHold<T>(name: string, fn: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }>;
}

export interface ChatStoreOptions {
  backend: ChatBackend;
  locks?: RunLocks;
  lockName: (chatId: string) => string;
  /** Tells other tabs a chat (or the list, null) changed so they re-read it. */
  announce?: (chatId: string | null) => void;
  now?: () => number;
  newId: () => string;
}

export interface NewChat {
  providerId: string | null;
  model: string | null;
  explore: boolean;
}

export type AiChatPatch = Partial<
  Pick<AiChat, "title" | "titleByUser" | "providerId" | "model" | "explore" | "savedNotes">
>;

export interface ChatStore {
  /** Reads every chat; a message left `streaming` by a run that is gone becomes `stopped` + "interrupted". */
  load(): Promise<void>;
  /** Chats not in the trash, newest `updated` first (ties: larger id first). */
  chats(): readonly AiChat[];
  trashed(): readonly AiChat[];
  getChat(id: string): AiChat | null;
  /** Reads the chat's messages into memory (once; see `refresh`). */
  loadMessages(chatId: string): Promise<readonly AiChatMessage[]>;
  messages(chatId: string): readonly AiChatMessage[];
  create(init: NewChat): Promise<AiChat>;
  appendUser(
    chatId: string,
    text: string,
    attachments: readonly AiChatAttachment[],
  ): Promise<AiChatMessage>;
  /** Starts the answer: a new `streaming` message, or the failed one at `replaceSeq` overwritten in place. */
  beginAnswer(
    chatId: string,
    who: { providerId: string; model: string },
    replaceSeq?: number,
  ): Promise<AiChatMessage>;
  /** Changes a message in memory only (streaming text); `commit` writes it. */
  patchLive(chatId: string, seq: number, patch: Partial<AiChatMessage>): void;
  /** Writes the message as it is in memory (with `patch` applied). */
  commit(chatId: string, seq: number, patch?: Partial<AiChatMessage>): Promise<AiChatMessage>;
  update(chatId: string, patch: AiChatPatch): Promise<AiChat>;
  trash(chatId: string): Promise<void>;
  restore(chatId: string): Promise<void>;
  /** Delete forever. */
  purge(chatId: string): Promise<void>;
  /** Adds a note id to the chat's saved notes (read inside the transaction). */
  addSavedNote(chatId: string, noteId: string): Promise<void>;
  emptyTrash(): Promise<void>;
  /** Runs `fn` as the only run of the chat; "busy" when it is answering here or in another tab. */
  withRunLock<T>(
    chatId: string,
    fn: () => Promise<T>,
  ): Promise<{ busy: false; value: T } | { busy: true }>;
  isRunning(chatId: string): boolean;
  /** Re-reads what another tab changed (`null`: the list). */
  refresh(chatId: string | null): Promise<void>;
  subscribe(fn: () => void): () => void;
  /** Total stored characters over all chats. */
  totalChars(): number;
  close(): void;
}

const sizeOf = (m: AiChatMessage): number =>
  m.text.length +
  (m.thinking?.length ?? 0) +
  (m.attachments ?? []).reduce((n, a) => n + a.text.length, 0);

const byRecent = (a: AiChat, b: AiChat): number =>
  b.updated - a.updated || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

export function createChatStore(opts: ChatStoreOptions): ChatStore {
  const { backend } = opts;
  const now = opts.now ?? Date.now;
  const chatMap = new Map<string, AiChat>();
  const msgMap = new Map<string, AiChatMessage[]>();
  const running = new Set<string>();
  const subs = new Set<() => void>();
  const emit = (): void => subs.forEach((fn) => fn());

  const must = async (tx: ChatTx, id: string): Promise<AiChat> => {
    const c = await tx.getChat(id);
    if (!c) throw new Error("This chat does not exist any more.");
    return c;
  };
  const setChat = (c: AiChat): void => void chatMap.set(c.id, c);
  const setMsg = (m: AiChatMessage): void => {
    const list = [...(msgMap.get(m.chatId) ?? [])];
    const at = list.findIndex((x) => x.seq === m.seq);
    if (at >= 0) list[at] = m;
    else {
      list.push(m);
      list.sort((a, b) => a.seq - b.seq);
    }
    msgMap.set(m.chatId, list);
  };

  const withLock = async <T>(
    chatId: string,
    fn: () => Promise<T>,
  ): Promise<{ busy: false; value: T } | { busy: true }> => {
    if (running.has(chatId)) return { busy: true };
    running.add(chatId);
    emit();
    try {
      if (!opts.locks) return { busy: false, value: await fn() };
      const r = await opts.locks.tryHold(opts.lockName(chatId), fn);
      return r.ran ? { busy: false, value: r.value } : { busy: true };
    } finally {
      running.delete(chatId);
      emit(); // the chat is no longer answering
    }
  };

  return {
    async load() {
      const list = await backend.listChats();
      chatMap.clear();
      for (const c of list) chatMap.set(c.id, c);
      // A message left streaming by a run that no longer exists (reload, crash): written only by whoever can take
      // the chat's lock, so a run in another tab is never touched.
      for (const c of list) {
        if (c.lastSeq < 1) continue;
        const last = await backend.readMessage(c.id, c.lastSeq);
        if (last?.state !== "streaming") continue;
        await withLock(c.id, async () => {
          await backend.run(async (tx) => {
            const m = await tx.getMessage(c.id, c.lastSeq);
            if (m?.state !== "streaming") return;
            await tx.putMessage({
              ...m,
              state: "stopped",
              notices: [...(m.notices ?? []), { kind: "interrupted" }],
            });
          });
          msgMap.delete(c.id);
        });
      }
      emit();
    },
    chats: () => [...chatMap.values()].filter((c) => c.trashedAt === null).sort(byRecent),
    trashed: () =>
      [...chatMap.values()]
        .filter((c) => c.trashedAt !== null)
        .sort((a, b) => (b.trashedAt ?? 0) - (a.trashedAt ?? 0) || (a.id < b.id ? 1 : -1)),
    getChat: (id) => chatMap.get(id) ?? null,
    async loadMessages(chatId) {
      const have = msgMap.get(chatId);
      if (have) return have;
      const list = await backend.listMessages(chatId);
      // A write that landed while reading wins: it is already in memory.
      if (!msgMap.has(chatId)) msgMap.set(chatId, list);
      emit();
      return msgMap.get(chatId)!;
    },
    messages: (chatId) => msgMap.get(chatId) ?? [],
    async create(init) {
      const t = now();
      const chat: AiChat = {
        v: CHAT_RECORD_VERSION,
        id: opts.newId(),
        title: "",
        titleByUser: false,
        providerId: init.providerId,
        model: init.model,
        explore: init.explore,
        created: t,
        updated: t,
        lastSeq: 0,
        trashedAt: null,
        savedNotes: [],
        chars: 0,
      };
      await backend.run((tx) => tx.putChat(chat));
      setChat(chat);
      msgMap.set(chat.id, []);
      emit();
      opts.announce?.(null);
      return chat;
    },
    async appendUser(chatId, text, attachments) {
      const t = now();
      const out = await backend.run(async (tx) => {
        const chat = await must(tx, chatId);
        const message: AiChatMessage = {
          v: 1,
          chatId,
          seq: chat.lastSeq + 1,
          role: "user",
          text,
          state: "done",
          ...(attachments.length > 0 ? { attachments: attachments.map((a) => ({ ...a })) } : {}),
        };
        const title =
          chat.title === "" && !chat.titleByUser ? chatTitleFrom(text) || chat.title : chat.title;
        const next: AiChat = {
          ...chat,
          title,
          lastSeq: message.seq,
          updated: t,
          chars: chat.chars + sizeOf(message),
        };
        // All writes of one operation are issued together, with no await between them (WebKit).
        await Promise.all([tx.putMessage(message), tx.putChat(next)]);
        return { message, next };
      });
      setMsg(out.message);
      setChat(out.next);
      emit();
      opts.announce?.(chatId);
      return out.message;
    },
    async beginAnswer(chatId, who, replaceSeq) {
      const t = now();
      const out = await backend.run(async (tx) => {
        const chat = await must(tx, chatId);
        let seq = chat.lastSeq + 1;
        let chars = chat.chars;
        if (replaceSeq !== undefined) {
          const old = await tx.getMessage(chatId, replaceSeq);
          if (old?.role !== "assistant" || replaceSeq !== chat.lastSeq)
            throw new Error("Only the last answer can be replaced.");
          seq = replaceSeq;
          chars -= sizeOf(old);
        }
        const message: AiChatMessage = {
          v: 1,
          chatId,
          seq,
          role: "assistant",
          text: "",
          providerId: who.providerId,
          model: who.model,
          state: "streaming",
        };
        const next: AiChat = {
          ...chat,
          lastSeq: Math.max(chat.lastSeq, seq),
          updated: t,
          chars: Math.max(0, chars),
        };
        // All writes of one operation are issued together, with no await between them (WebKit).
        await Promise.all([tx.putMessage(message), tx.putChat(next)]);
        return { message, next };
      });
      setMsg(out.message);
      setChat(out.next);
      emit();
      opts.announce?.(chatId);
      return out.message;
    },
    patchLive(chatId, seq, patch) {
      const cur = msgMap.get(chatId)?.find((m) => m.seq === seq);
      if (!cur) return;
      setMsg({ ...cur, ...patch });
      emit();
    },
    async commit(chatId, seq, patch) {
      const cur = msgMap.get(chatId)?.find((m) => m.seq === seq);
      if (!cur) throw new Error("No such message.");
      const message = { ...cur, ...patch };
      const t = now();
      const next = await backend.run(async (tx) => {
        const chat = await must(tx, chatId);
        const old = await tx.getMessage(chatId, seq);
        const delta = sizeOf(message) - (old ? sizeOf(old) : 0);
        const updated: AiChat = { ...chat, updated: t, chars: Math.max(0, chat.chars + delta) };
        await Promise.all([tx.putMessage(message), tx.putChat(updated)]);
        return updated;
      });
      setMsg(message);
      setChat(next);
      emit();
      opts.announce?.(chatId);
      return message;
    },
    async update(chatId, patch) {
      const next = await backend.run(async (tx) => {
        const chat = await must(tx, chatId);
        const merged: AiChat = { ...chat, ...patch };
        if (patch.title !== undefined) merged.title = patch.title.slice(0, 400);
        await tx.putChat(merged);
        return merged;
      });
      setChat(next);
      emit();
      opts.announce?.(chatId);
      return next;
    },
    async addSavedNote(chatId, noteId) {
      const next = await backend.run(async (tx) => {
        const chat = await must(tx, chatId); // read inside the transaction: a save in another tab is kept
        const merged: AiChat = {
          ...chat,
          savedNotes: chat.savedNotes.includes(noteId)
            ? chat.savedNotes
            : [...chat.savedNotes, noteId],
        };
        await tx.putChat(merged);
        return merged;
      });
      setChat(next);
      emit();
      opts.announce?.(chatId);
    },
    async trash(chatId) {
      const t = now();
      const next = await backend.run(async (tx) => {
        const chat = await must(tx, chatId);
        const merged = { ...chat, trashedAt: t };
        await tx.putChat(merged);
        return merged;
      });
      setChat(next);
      emit();
      opts.announce?.(chatId);
    },
    async restore(chatId) {
      const next = await backend.run(async (tx) => {
        const chat = await must(tx, chatId);
        const merged = { ...chat, trashedAt: null };
        await tx.putChat(merged);
        return merged;
      });
      setChat(next);
      emit();
      opts.announce?.(chatId);
    },
    async purge(chatId) {
      if (chatMap.get(chatId)?.trashedAt == null) return; // only a chat in "Deleted chats"
      await backend.run((tx) => tx.deleteChat(chatId));
      chatMap.delete(chatId);
      msgMap.delete(chatId);
      emit();
      opts.announce?.(chatId);
    },
    async emptyTrash() {
      const ids = [...chatMap.values()].filter((c) => c.trashedAt !== null).map((c) => c.id);
      for (const id of ids) {
        await backend.run((tx) => tx.deleteChat(id));
        chatMap.delete(id);
        msgMap.delete(id);
      }
      emit();
      opts.announce?.(null);
    },
    withRunLock: withLock,
    isRunning: (id) => running.has(id),
    async refresh(chatId) {
      if (chatId === null) {
        const list = await backend.listChats();
        const ids = new Set(list.map((c) => c.id));
        for (const k of [...chatMap.keys()]) if (!ids.has(k)) chatMap.delete(k);
        for (const c of list) if (!running.has(c.id)) chatMap.set(c.id, c);
        emit();
        return;
      }
      const list = await backend.listChats();
      const fresh = list.find((c) => c.id === chatId);
      if (!fresh) {
        chatMap.delete(chatId);
        msgMap.delete(chatId);
      } else if (!running.has(chatId)) {
        chatMap.set(chatId, fresh);
        if (msgMap.has(chatId)) msgMap.set(chatId, await backend.listMessages(chatId));
      }
      emit();
    },
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    totalChars: () => [...chatMap.values()].reduce((n, c) => n + c.chars, 0),
    close() {
      subs.clear();
      backend.close();
    },
  };
}

/** True when the stored text of all chats is large enough to suggest cleaning up. */
export const chatsAreLarge = (chars: number): boolean => chars > CHAT_LIMITS.warnTotalChars;
