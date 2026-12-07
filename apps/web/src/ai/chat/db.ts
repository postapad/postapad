// IndexedDB of the chats of one profile (name from `profileStoreNames`, never spelled here): stores `chats`
// (keyPath id), `messages` (keyPath [chatId, seq]) and `meta`. Device only: never exported, synced or sent anywhere.
// Records that do not read as chats or messages are skipped when listing and never deleted.
import {
  normalizeChat,
  normalizeChatMessage,
  type AiChat,
  type AiChatMessage,
} from "@postapad/core";
import { runWithEarlyRetry, TxFinishedEarly, type ChatBackend, type ChatTx } from "./backend";

export const CHATS_DB_VERSION = 1;

const req = <T>(r: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error("IndexedDB request failed"));
  });

export function openChatsDb(name: string, factory: IDBFactory = indexedDB): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = factory.open(name, CHATS_DB_VERSION);
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains("chats")) db.createObjectStore("chats", { keyPath: "id" });
      if (!db.objectStoreNames.contains("messages"))
        db.createObjectStore("messages", { keyPath: ["chatId", "seq"] });
      if (!db.objectStoreNames.contains("meta")) {
        const meta = db.createObjectStore("meta", { keyPath: "k" });
        meta.put({ k: "schema", v: CHATS_DB_VERSION });
      }
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error ?? new Error("IndexedDB open failed"));
    open.onblocked = () => reject(new Error("The chats database is blocked."));
  });
}

/**
 * One attempt in one read-write transaction. WebKit may commit a transaction while the body awaits something that
 * is not an IndexedDB request, so a transaction that finishes before the body settles is an error, never a result:
 * `TxFinishedEarly` says whether any write had already been issued (then the caller must not repeat the body).
 */
function runOnce<T>(db: IDBDatabase, fn: (tx: ChatTx) => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = db.transaction(["chats", "messages"], "readwrite");
    const chats = t.objectStore("chats");
    const messages = t.objectStore("messages");
    let value: T | undefined;
    let settled = false;
    let finished = false;
    let wrote = false;
    let done = false;
    const fail = (e: Error): void => {
      if (done) return;
      done = true;
      reject(e);
    };
    t.onerror = () => fail(t.error ?? new Error("IndexedDB transaction failed"));
    t.onabort = () => fail(t.error ?? new Error("IndexedDB transaction aborted"));
    t.oncomplete = () => {
      finished = true;
      if (settled) {
        if (!done) {
          done = true;
          resolve(value as T);
        }
        return;
      }
      // The body may only be a few microtasks behind its last request; give it one task, then call it early.
      setTimeout(() => {
        if (!settled) fail(new TxFinishedEarly(wrote));
      }, 0);
    };
    // Requests are created synchronously when called, so callers can issue all writes of one operation together.
    const write = (r: IDBRequest): Promise<void> => {
      wrote = true;
      return req(r).then(() => undefined);
    };
    const tx: ChatTx = {
      getChat: async (id) => normalizeChatRaw(await req(chats.get(id))),
      putChat: (c) => write(chats.put(c)),
      getMessage: async (c, s) => normalizeMessageRaw(await req(messages.get([c, s]))),
      putMessage: (m) => write(messages.put(m)),
      deleteChat: (id) =>
        Promise.all([
          write(chats.delete(id)),
          write(messages.delete(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]))),
        ]).then(() => undefined),
    };
    let body: Promise<T>;
    try {
      body = fn(tx);
    } catch (e) {
      body = Promise.reject(e instanceof Error ? e : new Error("chat transaction failed"));
    }
    body.then(
      (v) => {
        value = v;
        settled = true;
        if (finished && !done) {
          done = true;
          resolve(v);
        }
      },
      (e: unknown) => {
        settled = true;
        // A request on a transaction that already finished throws: nothing of this attempt was written.
        const err = finished
          ? new TxFinishedEarly(wrote)
          : e instanceof Error
            ? e
            : new Error("chat transaction failed");
        try {
          t.abort();
        } catch {
          /* already finished */
        }
        fail(err);
      },
    );
  });
}

/** The backend over an open database. */
export function createIdbChatBackend(db: IDBDatabase): ChatBackend {
  return {
    run<T>(fn: (tx: ChatTx) => Promise<T>): Promise<T> {
      return runWithEarlyRetry(() => runOnce(db, fn));
    },
    async listChats() {
      const t = db.transaction("chats", "readonly");
      const all = (await req(t.objectStore("chats").getAll())) as unknown[];
      return all.map(normalizeChat).filter((c): c is AiChat => c !== null);
    },
    async readMessage(chatId, seq) {
      const t = db.transaction("messages", "readonly");
      return normalizeMessageRaw(await req(t.objectStore("messages").get([chatId, seq])));
    },
    async listMessages(chatId) {
      const t = db.transaction("messages", "readonly");
      const range = IDBKeyRange.bound([chatId, 0], [chatId, Number.MAX_SAFE_INTEGER]);
      const all = (await req(t.objectStore("messages").getAll(range))) as unknown[];
      return all
        .map(normalizeChatMessage)
        .filter((m): m is AiChatMessage => m !== null)
        .sort((a, b) => a.seq - b.seq);
    },
    close: () => db.close(),
  };
}

const normalizeChatRaw = (raw: unknown): AiChat | null =>
  raw === undefined ? null : normalizeChat(raw);
const normalizeMessageRaw = (raw: unknown): AiChatMessage | null =>
  raw === undefined ? null : normalizeChatMessage(raw);

/** Deletes the whole database (profile purge). */
export function deleteChatsDb(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.deleteDatabase(name);
    r.onsuccess = () => resolve();
    r.onerror = () => reject(r.error ?? new Error("IndexedDB delete failed"));
    r.onblocked = () => resolve(); // finishes once the last connection closes
  });
}
