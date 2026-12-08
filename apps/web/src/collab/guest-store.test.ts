// The guest's replica cache: load what was saved, coalesce writes, keep them in order, survive a failing store.
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  MemoryYDocStore,
  bodyOf,
  bodyString,
  newNoteDoc,
  type StoredDoc,
  type YDocStore,
} from "@postapad/sync";
import { GuestStore, type GuestSnapshot } from "./guest-store";

const NOTE = "01JF0000000000000000000001";
const LINEAGE = { noteId: NOTE, lineage: "01JF00000000000000000000A1", epoch: 1 };

function docWith(text: string): Y.Doc {
  const doc = newNoteDoc(5);
  bodyOf(doc).insert(0, text);
  return doc;
}

const snap = (doc: Y.Doc, o: Partial<GuestSnapshot> = {}): GuestSnapshot => ({
  ...LINEAGE,
  hub: "vault-a",
  doc,
  base: "base",
  ...o,
});

/** A store whose writes finish only when the test says so. */
class SlowStore implements YDocStore {
  readonly puts: StoredDoc[] = [];
  private readonly waiting: (() => void)[] = [];
  readonly inner = new MemoryYDocStore();
  fail = false;

  get(hub: string, noteId: string): Promise<StoredDoc | null> {
    return this.inner.get(hub, noteId);
  }
  put(record: StoredDoc): Promise<void> {
    this.puts.push(record);
    return new Promise((resolve, reject) => {
      this.waiting.push(() => {
        if (this.fail) {
          reject(new Error("quota"));
          return;
        }
        void this.inner.put(record).then(resolve);
      });
    });
  }
  delete(hub: string, noteId: string): Promise<void> {
    return this.inner.delete(hub, noteId);
  }
  /** Lets the oldest waiting write finish. */
  async release(): Promise<void> {
    this.waiting.shift()?.();
    await new Promise((r) => setTimeout(r, 0));
  }
}

describe("GuestStore", () => {
  it("loads what was saved, for the same hub only", async () => {
    const store = new GuestStore(new MemoryYDocStore());
    store.save(snap(docWith("안녕 hello")));
    await store.flush();
    const got = await store.load("vault-a", NOTE);
    expect(got?.info).toEqual(LINEAGE);
    expect(got?.base).toBe("base");
    expect(bodyString(got!.doc)).toBe("안녕 hello");
    expect(await store.load("vault-b", NOTE)).toBeNull();
    expect(await store.load("vault-a", "other")).toBeNull();
  });

  it("encodes the replica when the write runs, so the newest state is stored", async () => {
    const mem = new MemoryYDocStore();
    const store = new GuestStore(mem);
    const doc = docWith("one");
    store.save(snap(doc));
    bodyOf(doc).insert(3, " two");
    await store.flush();
    const got = await store.load("vault-a", NOTE);
    expect(bodyString(got!.doc)).toBe("one two");
  });

  it("coalesces saves of one note while a write is running and keeps the order", async () => {
    const slow = new SlowStore();
    const store = new GuestStore(slow);
    const doc = docWith("a");
    store.save(snap(doc, { base: "1" }));
    await Promise.resolve();
    store.save(snap(doc, { base: "2" }));
    store.save(snap(doc, { base: "3" }));
    await slow.release();
    await slow.release();
    await store.flush();
    expect(slow.puts.map((p) => p.base)).toEqual(["1", "3"]);
    expect((await slow.inner.get("vault-a", NOTE))?.base).toBe("3");
  });

  it("keeps notes apart", async () => {
    const mem = new MemoryYDocStore();
    const store = new GuestStore(mem);
    store.save(snap(docWith("x")));
    store.save(snap(docWith("y"), { noteId: "n2" }));
    store.save(snap(docWith("z"), { hub: "vault-b" }));
    await store.flush();
    expect(await mem.get("vault-a", NOTE)).not.toBeNull();
    expect(await mem.get("vault-a", "n2")).not.toBeNull();
    expect(await mem.get("vault-b", NOTE)).not.toBeNull();
  });

  it("a failed write is reported and the next save writes again", async () => {
    const slow = new SlowStore();
    const errors: unknown[] = [];
    const store = new GuestStore(slow, (e) => errors.push(e));
    slow.fail = true;
    store.save(snap(docWith("a")));
    await Promise.resolve(); // the write starts on the next microtask
    await slow.release();
    await store.flush();
    expect(errors).toHaveLength(1);
    slow.fail = false;
    store.save(snap(docWith("b")));
    await Promise.resolve(); // the write starts on the next microtask
    await slow.release();
    await store.flush();
    expect(await store.load("vault-a", NOTE)).not.toBeNull();
  });

  it("a damaged record loads as nothing", async () => {
    const mem = new MemoryYDocStore();
    await mem.put({
      ...LINEAGE,
      hub: "vault-a",
      update: new Uint8Array([255, 255, 255]),
      base: "",
    });
    const store = new GuestStore(mem);
    expect(await store.load("vault-a", NOTE)).toBeNull();
  });

  it("a store that cannot be read loads as nothing and reports it", async () => {
    const errors: unknown[] = [];
    const broken: YDocStore = {
      get: () => Promise.reject(new Error("blocked")),
      put: () => Promise.resolve(),
      delete: () => Promise.resolve(),
    };
    const store = new GuestStore(broken, (e) => errors.push(e));
    expect(await store.load("vault-a", NOTE)).toBeNull();
    expect(errors).toHaveLength(1);
  });

  it("forget drops an unwritten save and the stored record", async () => {
    const mem = new MemoryYDocStore();
    const store = new GuestStore(mem);
    store.save(snap(docWith("a")));
    await store.flush();
    store.save(snap(docWith("b")));
    await store.forget("vault-a", NOTE);
    expect(await mem.get("vault-a", NOTE)).toBeNull();
  });
});
