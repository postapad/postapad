// A local guest's unconfirmed text in its pending-mirror entry: kept until the host confirmed it stored, asked again
// after a change or a new join, and surviving a host that went away before it received the text.
import { describe, expect, it } from "vitest";
import {
  MemoryYDocStore,
  ORIGIN,
  bodyOf,
  newNoteDoc,
  openNoteHub,
  type Identity,
} from "@postapad/sync";
import type { PendingStorage } from "../storage/save-scheduler";
import { GuestMirror } from "./guest-mirror";
import { GuestReplica, HostSession, connectLocal } from "./session";

const ID = "01JF0000000000000000000003";
const FILE = `---\nid: ${ID}\n---\nhello\n`;
const ME: Identity = { deviceId: "dev", name: "This device" };
const KEY = "postapad:pending:page:" + ID;

class MemStorage implements PendingStorage {
  readonly map = new Map<string, string>();
  getItem = (k: string) => this.map.get(k) ?? null;
  setItem = (k: string, v: string) => void this.map.set(k, v);
  removeItem = (k: string) => void this.map.delete(k);
  key = (i: number) => [...this.map.keys()][i] ?? null;
  get length() {
    return this.map.size;
  }
}
const entryText = (s: MemStorage): string | null => {
  const raw = s.getItem(KEY);
  return raw === null ? null : (JSON.parse(raw) as { text: string }).text;
};

/** A flush the test answers by hand. */
function manualFlush() {
  const asks: ((ok: boolean) => void)[] = [];
  return {
    asks,
    flush: () => new Promise<boolean>((r) => asks.push(r)),
  };
}
const tick = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

function mirror(
  storage: MemStorage,
  flush: () => Promise<boolean>,
  o: { live?: () => boolean } = {},
) {
  let text = "a";
  const m = new GuestMirror({
    storage,
    key: KEY,
    text: () => text,
    base: () => "rev-1",
    live: o.live ?? (() => true),
    flush,
    now: () => 1,
  });
  return { m, set: (t: string) => (text = t) };
}

describe("guest mirror", () => {
  it("keeps a change until the host confirms it, then removes the entry", async () => {
    const s = new MemStorage();
    const f = manualFlush();
    const { m, set } = mirror(s, f.flush);
    set("a1");
    m.changed();
    expect(entryText(s)).toBe("a1");
    expect(JSON.parse(s.getItem(KEY)!)).toMatchObject({ base: "rev-1" });
    await tick();
    expect(f.asks).toHaveLength(1);
    f.asks[0]!(true);
    await tick();
    expect(s.getItem(KEY)).toBeNull();
    expect(m.holds()).toBe(false);
  });

  it("a change while the question is out asks again; the entry stays until the last one is confirmed", async () => {
    const s = new MemStorage();
    const f = manualFlush();
    const { m, set } = mirror(s, f.flush);
    m.changed();
    await tick();
    set("a2");
    m.changed();
    expect(f.asks).toHaveLength(1); // one question at a time
    f.asks[0]!(true);
    await tick();
    expect(entryText(s)).toBe("a2");
    expect(f.asks).toHaveLength(2);
    f.asks[1]!(true);
    await tick();
    expect(s.getItem(KEY)).toBeNull();
  });

  it("no host to confirm (it went away): the entry stays; the next join asks again", async () => {
    const s = new MemStorage();
    const f = manualFlush();
    const { m, set } = mirror(s, f.flush);
    set("typed while the host closed");
    m.changed();
    await tick();
    f.asks[0]!(false);
    await tick();
    expect(entryText(s)).toBe("typed while the host closed");
    m.resume();
    await tick();
    f.asks[1]!(true);
    await tick();
    expect(s.getItem(KEY)).toBeNull();
  });

  it("asks nothing before the replica joined (its changes have not gone out yet)", async () => {
    const s = new MemStorage();
    const f = manualFlush();
    let live = false;
    const { m } = mirror(s, f.flush, { live: () => live });
    m.changed();
    await tick();
    expect(f.asks).toHaveLength(0);
    expect(entryText(s)).toBe("a");
    live = true;
    m.resume();
    await tick();
    expect(f.asks).toHaveLength(1);
  });
});

async function hostOn(store: MemoryYDocStore, file: string) {
  const written: string[] = [];
  const hub = await openNoteHub({
    store,
    hubId: "vault",
    noteId: ID,
    file,
    newLineageId: () => "01JF00000000000000000000L2",
    hub: { host: ME },
  });
  const host = new HostSession({
    hub,
    hubId: "vault",
    store,
    write: (text) => {
      written.push(text);
      return Promise.resolve({ ok: true });
    },
    conflict: () => {
      throw new Error("no conflict expected");
    },
  });
  return { host, written };
}

describe("leaving with text no host confirmed", () => {
  it("is stored at once (with the text and the rev it was typed on), then the entry goes", async () => {
    const s = new MemStorage();
    const f = manualFlush();
    const { m, set } = mirror(s, f.flush);
    set("unconfirmed");
    m.changed();
    await tick();
    f.asks[0]!(false); // the host went away
    await tick();
    const got: [string, string | undefined][] = [];
    expect(
      await m.settleNow((text, base) => {
        got.push([text, base]);
        return Promise.resolve();
      }),
    ).toBe(true);
    expect(got).toEqual([["unconfirmed", "rev-1"]]);
    expect(s.getItem(KEY)).toBeNull();
  });

  it("a store that fails leaves the entry for recovery", async () => {
    const s = new MemStorage();
    const f = manualFlush();
    const { m } = mirror(s, f.flush);
    m.changed();
    await tick();
    f.asks[0]!(false);
    await tick();
    expect(await m.settleNow(() => Promise.reject(new Error("full")))).toBe(false);
    expect(entryText(s)).toBe("a");
  });
});

describe("the host goes away before it received a guest's text", () => {
  it("the text stays mirrored, reaches the next host, and the entry goes once that host stored it", async () => {
    const store = new MemoryYDocStore();
    const s = new MemStorage();
    const first = await hostOn(store, FILE);
    const replica = await GuestReplica.open({
      noteId: ID,
      hub: "vault",
      store: null,
      events: { conflict: () => undefined },
      newDoc: () => newNoteDoc(41),
    });
    let current: HostSession | null = first.host;
    const m = new GuestMirror({
      storage: s,
      key: KEY,
      text: () => replica.text(),
      base: () => undefined,
      live: () => replica.isLive(),
      flush: async () => {
        if (!current) return false;
        await current.settle();
        return true;
      },
    });
    replica.ydoc.on("update", (_u: Uint8Array, origin: unknown) => {
      if (origin !== ORIGIN.remote) m.changed();
    });
    const off = connectLocal(first.host, replica, ME, "editor", 7, true);
    await tick();
    expect(replica.isLive()).toBe(true);
    // The guest types; the host never receives it (its window closed in between).
    // (Its flush question is never answered: the window that would answer is gone.)
    replica.holdOutgoing(true);
    current = null;
    const body = bodyOf(replica.ydoc);
    body.insert(body.length, "guest line\n");
    off();
    await first.host.stop();
    await tick();
    expect(entryText(s)).toContain("guest line");
    expect(first.written.join("")).not.toContain("guest line");
    // The next host (from the stored state and the file); the guest joins it and its text goes out.
    replica.holdOutgoing(false);
    const second = await hostOn(store, first.written.at(-1) ?? FILE);
    current = second.host;
    connectLocal(second.host, replica, ME, "editor", 8, true);
    await tick();
    m.resume();
    await tick();
    await second.host.settle();
    await tick();
    expect(second.written.at(-1)).toContain("guest line");
    expect(s.getItem(KEY)).toBeNull();
  });
});
