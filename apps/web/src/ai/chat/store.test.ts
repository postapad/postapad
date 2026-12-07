import { describe, expect, it } from "vitest";
import { createMemoryBackend } from "./backend";
import { createChatStore, type RunLocks } from "./store";

let n = 0;
const make = (locks?: RunLocks, backend = createMemoryBackend()) => {
  const announced: (string | null)[] = [];
  const store = createChatStore({
    backend,
    ...(locks ? { locks } : {}),
    lockName: (id) => `lock:${id}`,
    announce: (id) => announced.push(id),
    now: () => 1000,
    newId: () => `C${++n}`,
  });
  return { store, backend, announced };
};
const init = { providerId: "p", model: "m", explore: false };

describe("chat store", () => {
  it("assigns seq inside the write, even for racing writes", async () => {
    const { store } = make();
    const c = await store.create(init);
    const [a, b] = await Promise.all([
      store.appendUser(c.id, "one", []),
      store.appendUser(c.id, "two", []),
    ]);
    expect([a.seq, b.seq].sort()).toEqual([1, 2]);
    const ans = await store.beginAnswer(c.id, { providerId: "p", model: "m" });
    expect(ans.seq).toBe(3);
    expect(store.getChat(c.id)!.lastSeq).toBe(3);
    expect(store.messages(c.id).map((m) => m.seq)).toEqual([1, 2, 3]);
  });

  it("titles the chat from its first message and counts characters", async () => {
    const { store } = make();
    const c = await store.create(init);
    await store.appendUser(c.id, "\n  What is up?\nmore", [
      { kind: "note", noteId: "N", title: "T", text: "12345" },
    ]);
    expect(store.getChat(c.id)).toMatchObject({ title: "What is up?", chars: 19 + 5 });
    await store.update(c.id, { title: "Mine", titleByUser: true });
    await store.appendUser(c.id, "again", []);
    expect(store.getChat(c.id)!.title).toBe("Mine");
  });

  it("keeps partial text on commit and overwrites a failed answer in place", async () => {
    const { store, backend } = make();
    const c = await store.create(init);
    await store.appendUser(c.id, "q", []);
    const a = await store.beginAnswer(c.id, { providerId: "p", model: "m" });
    store.patchLive(c.id, a.seq, { text: "part" });
    expect(backend.raw.messages.get(`${c.id}\u0000${a.seq}`)!.text).toBe(""); // not persisted yet
    await store.commit(c.id, a.seq, { state: "error", error: { kind: "network", message: "x" } });
    expect(store.messages(c.id)[1]).toMatchObject({ text: "part", state: "error" });
    const again = await store.beginAnswer(c.id, { providerId: "p", model: "m2" }, a.seq);
    expect(again.seq).toBe(a.seq);
    expect(store.getChat(c.id)!.lastSeq).toBe(2);
    await expect(store.beginAnswer(c.id, { providerId: "p", model: "m" }, 1)).rejects.toThrow();
  });

  it("marks an answer left streaming as stopped + interrupted when it can take the lock", async () => {
    const { store, backend } = make();
    const c = await store.create(init);
    await store.appendUser(c.id, "q", []);
    await store.beginAnswer(c.id, { providerId: "p", model: "m" });
    const second = make(undefined, backend).store;
    await second.load();
    const msgs = await second.loadMessages(c.id);
    expect(msgs[1]).toMatchObject({ state: "stopped", notices: [{ kind: "interrupted" }] });
  });

  it("leaves a streaming answer alone while another tab holds the chat's lock", async () => {
    const { store, backend } = make();
    const c = await store.create(init);
    await store.appendUser(c.id, "q", []);
    await store.beginAnswer(c.id, { providerId: "p", model: "m" });
    const held: RunLocks = { tryHold: () => Promise.resolve({ ran: false }) };
    const second = make(held, backend).store;
    await second.load();
    expect((await second.loadMessages(c.id))[1]!.state).toBe("streaming");
  });

  it("trashes, restores and deletes forever only from the trash", async () => {
    const { store, backend } = make();
    const c = await store.create(init);
    await store.appendUser(c.id, "q", []);
    await store.purge(c.id); // not in the trash: nothing happens
    expect(store.getChat(c.id)).not.toBeNull();
    await store.trash(c.id);
    expect(store.chats()).toHaveLength(0);
    expect(store.trashed()).toHaveLength(1);
    await store.restore(c.id);
    expect(store.chats().map((x) => x.id)).toEqual([c.id]);
    expect(store.getChat(c.id)!.trashedAt).toBeNull();
    await store.trash(c.id);
    await store.purge(c.id);
    expect(backend.raw.chats.size).toBe(0);
    expect(backend.raw.messages.size).toBe(0);
  });

  it("refuses a second run of one chat and releases after it ends", async () => {
    const { store } = make();
    const c = await store.create(init);
    let release!: () => void;
    const first = store.withRunLock(c.id, () => new Promise<void>((r) => (release = r)));
    expect(store.isRunning(c.id)).toBe(true);
    expect(await store.withRunLock(c.id, () => Promise.resolve(1))).toEqual({ busy: true });
    release();
    expect(await first).toMatchObject({ busy: false });
    expect(await store.withRunLock(c.id, () => Promise.resolve(2))).toEqual({
      busy: false,
      value: 2,
    });
  });

  it("reports busy when the web lock is held in another tab", async () => {
    const { store } = make({ tryHold: () => Promise.resolve({ ran: false }) });
    const c = await store.create(init);
    expect(await store.withRunLock(c.id, () => Promise.resolve(1))).toEqual({ busy: true });
    expect(store.isRunning(c.id)).toBe(false);
  });

  it("sorts newest first and re-reads what another tab wrote", async () => {
    const backend = createMemoryBackend();
    const a = make(undefined, backend).store;
    const b = make(undefined, backend).store;
    await a.load();
    await b.load();
    const c = await a.create(init);
    await a.appendUser(c.id, "hello", []);
    expect(b.getChat(c.id)).toBeNull();
    await b.refresh(null);
    await b.loadMessages(c.id);
    expect(b.getChat(c.id)!.title).toBe("hello");
    await a.appendUser(c.id, "more", []);
    await b.refresh(c.id);
    expect(b.messages(c.id)).toHaveLength(2);
  });

  it("adds saved notes from the stored chat, so another tab's save is kept", async () => {
    const backend = createMemoryBackend();
    const a = make(undefined, backend).store;
    const b = make(undefined, backend).store;
    const c = await a.create(init);
    await b.refresh(null);
    await a.addSavedNote(c.id, "N1");
    await b.addSavedNote(c.id, "N2");
    expect(backend.raw.chats.get(c.id)!.savedNotes).toEqual(["N1", "N2"]);
  });
});
