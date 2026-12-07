// Where chats are kept: one interface, an IndexedDB implementation (db.ts) and an in-memory one for tests. All writes of
// one operation happen in one `run`, so a message's `seq` and the chat's `lastSeq` can never disagree.
import type { AiChat, AiChatMessage } from "@postapad/core";

/** What one `run` may read and write; reads see the writes made before them in the same run. */
export interface ChatTx {
  getChat(id: string): Promise<AiChat | null>;
  putChat(chat: AiChat): Promise<void>;
  getMessage(chatId: string, seq: number): Promise<AiChatMessage | null>;
  putMessage(message: AiChatMessage): Promise<void>;
  /** Removes a chat and all its messages (Delete forever). */
  deleteChat(id: string): Promise<void>;
}

export interface ChatBackend {
  /** Runs `fn` as one transaction: all its writes apply together or not at all. */
  run<T>(fn: (tx: ChatTx) => Promise<T>): Promise<T>;
  /** Every chat record that reads as a chat (others are skipped, never deleted). */
  listChats(): Promise<AiChat[]>;
  /** One message, read in a read-only transaction (null: none or not a message). */
  readMessage(chatId: string, seq: number): Promise<AiChatMessage | null>;
  /** The chat's messages in seq order (records that do not read as messages are skipped). */
  listMessages(chatId: string): Promise<AiChatMessage[]>;
  close(): void;
}

/** The transaction finished before the body did (WebKit). `wrote`: a write had already been issued. */
export class TxFinishedEarly extends Error {
  constructor(readonly wrote: boolean) {
    super("The chat transaction finished early.");
  }
}

/** Runs one attempt; when the transaction finished early before any write, nothing changed, so tries once more. */
export async function runWithEarlyRetry<T>(attempt: () => Promise<T>): Promise<T> {
  try {
    return await attempt();
  } catch (e) {
    if (e instanceof TxFinishedEarly && !e.wrote) return attempt();
    throw e;
  }
}

/** A backend in memory (tests). A failed `fn` leaves nothing written. */
export function createMemoryBackend(): ChatBackend & {
  raw: { chats: Map<string, AiChat>; messages: Map<string, AiChatMessage> };
} {
  const chats = new Map<string, AiChat>();
  const messages = new Map<string, AiChatMessage>();
  const key = (c: string, s: number): string => `${c}\u0000${s}`;
  async function once<T>(fn: (tx: ChatTx) => Promise<T>): Promise<T> {
    const wChats = new Map(chats);
    const wMessages = new Map(messages);
    const tx: ChatTx = {
      getChat: (id) => Promise.resolve(structuredClone(wChats.get(id) ?? null)),
      putChat: (c) => {
        wChats.set(c.id, structuredClone(c));
        return Promise.resolve();
      },
      getMessage: (c, s) => Promise.resolve(structuredClone(wMessages.get(key(c, s)) ?? null)),
      putMessage: (m) => {
        wMessages.set(key(m.chatId, m.seq), structuredClone(m));
        return Promise.resolve();
      },
      deleteChat: (id) => {
        wChats.delete(id);
        for (const k of [...wMessages.keys()]) if (k.startsWith(`${id}\u0000`)) wMessages.delete(k);
        return Promise.resolve();
      },
    };
    const out = await fn(tx);
    chats.clear();
    wChats.forEach((v, k) => chats.set(k, v));
    messages.clear();
    wMessages.forEach((v, k) => messages.set(k, v));
    return out;
  }
  // Read-write transactions of one database run one after another, as in IndexedDB.
  let queue: Promise<unknown> = Promise.resolve();
  return {
    raw: { chats, messages },
    run(fn) {
      const next = queue.then(() => once(fn));
      queue = next.catch(() => undefined);
      return next;
    },
    listChats: () => Promise.resolve([...chats.values()].map((c) => structuredClone(c))),
    readMessage: (c, s) => Promise.resolve(structuredClone(messages.get(key(c, s)) ?? null)),
    listMessages: (chatId) =>
      Promise.resolve(
        [...messages.values()]
          .filter((m) => m.chatId === chatId)
          .sort((a, b) => a.seq - b.seq)
          .map((m) => structuredClone(m)),
      ),
    close: () => undefined,
  };
}
