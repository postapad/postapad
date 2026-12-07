// A backend that behaves like a WebKit transaction that auto-commits whenever no request is pending: right after the
// last pending write finishes (before the body continues), or, when asked, after the first read of the first attempt.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AiChat, AiChatMessage } from "@postapad/core";
import { runWithEarlyRetry, TxFinishedEarly, type ChatBackend, type ChatTx } from "./backend";
import { createChatStore } from "./store";

function webkitBackend() {
  const chats = new Map<string, AiChat>();
  const messages = new Map<string, AiChatMessage>();
  const key = (c: string, s: number): string => `${c}\u0000${s}`;
  let attempts = 0;
  let armedAt = -1; // the attempt number whose first read ends the transaction
  let queue: Promise<unknown> = Promise.resolve();
  async function attempt<T>(fn: (tx: ChatTx) => Promise<T>): Promise<T> {
    attempts++;
    const first = attempts === armedAt;
    const st = { finished: false, pending: 0, wrote: false, settled: false };
    const finish = (): void => {
      st.finished = true;
    };
    const op = <R>(isWrite: boolean, run: () => R): Promise<R> => {
      if (st.finished) return Promise.reject(new Error("TransactionInactiveError"));
      if (isWrite) st.wrote = true;
      st.pending++;
      const result = run(); // a write is durable at once (staged and committed together here)
      return new Promise<R>((resolve) => {
        queueMicrotask(() => {
          st.pending--;
          if (st.pending === 0 && !st.settled && (isWrite || first)) finish();
          resolve(result);
        });
      });
    };
    const tx: ChatTx = {
      getChat: (id) => op(false, () => structuredClone(chats.get(id) ?? null)),
      getMessage: (c, s) => op(false, () => structuredClone(messages.get(key(c, s)) ?? null)),
      putChat: (c) => op(true, () => void chats.set(c.id, structuredClone(c))),
      putMessage: (m) =>
        op(true, () => void messages.set(key(m.chatId, m.seq), structuredClone(m))),
      deleteChat: (id) =>
        Promise.all([
          op(true, () => void chats.delete(id)),
          op(true, () => {
            for (const k of [...messages.keys()])
              if (k.startsWith(`${id}\u0000`)) messages.delete(k);
          }),
        ]).then(() => undefined),
    };
    try {
      const v = await fn(tx);
      st.settled = true;
      if (st.finished && first && !st.wrote) throw new TxFinishedEarly(false);
      return v;
    } catch (e) {
      st.settled = true;
      if (st.finished) throw new TxFinishedEarly(st.wrote);
      throw e;
    }
  }
  const backend: ChatBackend = {
    run: (fn) => {
      const next = queue.then(() => runWithEarlyRetry(() => attempt(fn)));
      queue = next.catch(() => undefined);
      return next;
    },
    listChats: () => Promise.resolve([...chats.values()]),
    readMessage: (c, s) => Promise.resolve(messages.get(key(c, s)) ?? null),
    listMessages: (id) =>
      Promise.resolve(
        [...messages.values()].filter((m) => m.chatId === id).sort((a, b) => a.seq - b.seq),
      ),
    close: () => undefined,
  };
  return {
    backend,
    chats,
    messages,
    attempts: () => attempts,
    armNext: () => (armedAt = attempts + 1),
  };
}

let n = 0;
const make = (b: ChatBackend) =>
  createChatStore({
    backend: b,
    lockName: (id) => `lock:${id}`,
    now: () => 1000,
    newId: () => `W${++n}`,
  });
const init = { providerId: "p", model: "m", explore: false };

describe("chat store on a transaction that commits early", () => {
  it("never leaves a message without its chat update", async () => {
    const w = webkitBackend();
    const store = make(w.backend);
    const c = await store.create(init);
    await store.appendUser(c.id, "q", []);
    const a = await store.beginAnswer(c.id, { providerId: "p", model: "m" });
    await store.commit(c.id, a.seq, { text: "done", state: "done" });
    expect(w.chats.get(c.id)!.lastSeq).toBe(2);
    expect([...w.messages.keys()]).toHaveLength(2);
    expect(w.messages.get(`${c.id}\u00002`)!.text).toBe("done");
  });

  it("deletes a chat and its messages together", async () => {
    const w = webkitBackend();
    const store = make(w.backend);
    const c = await store.create(init);
    await store.appendUser(c.id, "q", []);
    await store.trash(c.id);
    await store.purge(c.id);
    expect(w.chats.size).toBe(0);
    expect(w.messages.size).toBe(0);
  });

  it("retries a body whose transaction finished before its writes, once", async () => {
    const w = webkitBackend();
    const store = make(w.backend);
    const c = await store.create(init);
    w.armNext();
    const before = w.attempts();
    const m = await store.appendUser(c.id, "hello", []);
    expect(w.attempts() - before).toBe(2);
    expect(m.seq).toBe(1);
    expect(w.chats.get(c.id)!.lastSeq).toBe(1);
    expect(w.messages.size).toBe(1);
  });

  it("rejects instead of resolving when the transaction finished after a write", async () => {
    const w = webkitBackend();
    await expect(
      w.backend.run(async (tx) => {
        await tx.putChat({ id: "x" } as AiChat);
        await tx.putChat({ id: "y" } as AiChat); // the first write ended the transaction
        return 1;
      }),
    ).rejects.toBeInstanceOf(TxFinishedEarly);
    expect(w.chats.has("y")).toBe(false);
  });
});

describe("write discipline", () => {
  it("issues no write after an await on another write in store.ts and db.ts", () => {
    for (const f of ["store.ts", "db.ts"]) {
      const src = readFileSync(new URL(`./${f}`, import.meta.url), "utf8");
      const seq = src.match(/await tx\.(?:put|delete)\w*\([^;]*\);\s*await /g);
      expect(seq, f).toBeNull();
    }
  });
});
