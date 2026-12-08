import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addProfile,
  emptyRegistry,
  PROFILES_KEY,
  parseRegistry,
  profileStoreNames,
  restoreProfile,
  serializeRegistry,
  trashProfile,
} from "@postapad/core";
import { purgeProfile } from "./purge";
import { rediscoverProfileEntries, readRegistry, updateRegistry } from "./registry-store";
import { resolveProfileId } from "./resolve";

const P = "01JF0000000000000000000000";
const names = profileStoreNames(P);

class FakeStorage {
  private m = new Map<string, string>();
  get length(): number {
    return this.m.size;
  }
  key(i: number): string | null {
    return [...this.m.keys()][i] ?? null;
  }
  getItem(k: string): string | null {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.m.set(k, v);
  }
  removeItem(k: string): void {
    this.m.delete(k);
  }
}

interface FakeRequest {
  onsuccess: (() => void) | null;
  onblocked: (() => void) | null;
  onerror: (() => void) | null;
  error: null;
  name?: string;
}

let ls: FakeStorage;
let lockState: { held: { name: string }[]; pending: { name: string }[] };
let deletes: FakeRequest[];
let dbNames: string[];

function install(): void {
  ls = new FakeStorage();
  lockState = { held: [], pending: [] };
  deletes = [];
  dbNames = [];
  vi.stubGlobal("localStorage", ls);
  vi.stubGlobal("navigator", {
    locks: {
      query: () => Promise.resolve(lockState),
      request: (_n: string, run: () => unknown) => Promise.resolve().then(run),
    },
  });
  vi.stubGlobal("indexedDB", {
    deleteDatabase: (name: string): FakeRequest => {
      const req: FakeRequest = {
        onsuccess: null,
        onblocked: null,
        onerror: null,
        error: null,
        name,
      };
      deletes.push(req);
      return req;
    },
    databases: () => Promise.resolve(dbNames.map((name) => ({ name }))),
  });
}

const seed = (trashed = true): void => {
  let r = addProfile(emptyRegistry(), P, "Work", "green", 1);
  if (trashed) r = trashProfile(r, P, 2);
  ls.setItem(PROFILES_KEY, serializeRegistry(r));
  ls.setItem(names.settings, "{}");
  ls.setItem("postapad:settings", "{}");
};
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

beforeEach(install);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("purgeProfile", () => {
  it("deletes the database, the profile's keys and the entry, and keeps the default profile's keys", async () => {
    seed();
    const done = purgeProfile(P);
    await flush();
    deletes[0]!.onsuccess?.();
    expect(await done).toBe("done");
    expect(ls.getItem(names.settings)).toBeNull();
    expect(ls.getItem("postapad:settings")).toBe("{}");
    expect(readRegistry().profiles.map((p) => p.id)).toEqual(["default"]);
  });

  it("deletes the profile's git database (token, sync state) together with its notes database", async () => {
    seed();
    const done = purgeProfile(P);
    await flush();
    deletes[0]!.onsuccess?.();
    expect(await done).toBe("done");
    expect(deletes.map((d) => d.name)).toEqual([
      names.db,
      names.gitSecretsDb,
      names.aiChatsDb,
      names.aiDreamDb,
      names.pluginsDb,
    ]);
    expect(names.gitSecretsDb.startsWith("postapad-")).toBe(true);
  });

  it("refuses when any lock of the profile is held or pending, and changes nothing", async () => {
    seed();
    lockState.pending = [{ name: names.noteLock("01JF0000000000000000000001") }];
    expect(await purgeProfile(P)).toBe("locked");
    expect(deletes).toHaveLength(0);
    const e = readRegistry().profiles.find((p) => p.id === P)!;
    expect(e.purging).toBeUndefined();
    expect(
      restoreProfile(readRegistry(), P).profiles.find((p) => p.id === P)!.trashedAt,
    ).toBeNull();
  });

  it("treats a blocked delete as waiting, not as failure, and keeps the profile marked", async () => {
    vi.useFakeTimers();
    seed();
    const onWaiting = vi.fn();
    const done = purgeProfile(P, { onWaiting, blockedTimeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(0);
    deletes[0]!.onblocked?.();
    expect(onWaiting).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1001);
    expect(await done).toBe("waiting");
    const e = readRegistry().profiles.find((p) => p.id === P)!;
    expect(e.purging).toBe(true);
    expect(() => restoreProfile(readRegistry(), P)).toThrow(/being deleted/);
    // A second run (the queued delete has completed by now) finishes the job.
    const again = purgeProfile(P);
    await vi.advanceTimersByTimeAsync(0);
    deletes[1]!.onsuccess?.();
    expect(await again).toBe("done");
    expect(readRegistry().profiles.map((p) => p.id)).toEqual(["default"]);
  });

  it("finishes after a block that clears before the timeout", async () => {
    seed();
    const done = purgeProfile(P, { blockedTimeoutMs: 60000 });
    await flush();
    deletes[0]!.onblocked?.();
    deletes[0]!.onsuccess?.();
    expect(await done).toBe("done");
  });

  it("a Restore that arrives once the delete started is refused", async () => {
    seed();
    const done = purgeProfile(P);
    await flush();
    await expect(updateRegistry((r) => restoreProfile(r, P))).rejects.toThrow(/being deleted/);
    deletes[0]!.onsuccess?.();
    expect(await done).toBe("done");
  });

  it("refuses a profile that is not in the trash", async () => {
    seed(false);
    expect(await purgeProfile(P)).toBe("refused");
    expect(deletes).toHaveLength(0);
  });
});

describe("purged profiles do not come back", () => {
  it("rediscovery skips a purged id even when its database is still listed", async () => {
    seed();
    const done = purgeProfile(P);
    await flush();
    deletes[0]!.onsuccess?.();
    await done;
    dbNames = [names.db];
    await rediscoverProfileEntries(5);
    expect(readRegistry().profiles.map((p) => p.id)).toEqual(["default"]);
  });

  it("an old ?profile= link of a purged profile opens the default profile with a notice", async () => {
    seed();
    const done = purgeProfile(P);
    await flush();
    deletes[0]!.onsuccess?.();
    await done;
    const text = ls.getItem(PROFILES_KEY);
    expect(parseRegistry(text).registry.purged).toEqual([P]);
    expect(
      resolveProfileId({ search: `?profile=${P}`, session: null, registryText: text }),
    ).toEqual({
      id: "default",
      notice: "not-found",
    });
    expect(
      resolveProfileId({ search: `?view=note&profile=${P}`, session: null, registryText: text }).id,
    ).toBe("default");
  });

  it("a profile being deleted is not opened", () => {
    seed();
    const marked = { ...readRegistry() };
    marked.profiles = marked.profiles.map((p) => (p.id === P ? { ...p, purging: true } : p));
    expect(
      resolveProfileId({
        search: `?profile=${P}`,
        session: null,
        registryText: serializeRegistry(marked),
      }),
    ).toEqual({ id: "default", notice: "trashed" });
  });
});
