// Startup recovery and the note lock: where leftover text may be written in place, and what a take over sees meanwhile.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
const fakeLocks = {
  holds: vi.fn((): boolean => false),
  holdsUnchanged: vi.fn((): boolean => true),
  askIdle: vi.fn((id: string) => Promise.resolve(id === "never")),
  busyWhile: vi.fn(async <T>(id: string, fn: () => Promise<T>): Promise<T> => {
    calls.push(`busy ${id}`);
    try {
      return await fn();
    } finally {
      calls.push(`idle ${id}`);
    }
  }),
  whileHeldFor: vi.fn(<T>(_id: string, fn: () => Promise<T>): Promise<T> => fn()),
};
vi.mock("../src/windows/edit-lock-page", () => ({ editLocks: () => fakeLocks }));
// whileFree only needs the lock manager and the edit locks. The heavy neighbours of notes/session (note store,
// backends, recovery, platform) are stubbed so the module loads without their import graph; that load used to run
// past the hook timeout on a busy machine.
vi.mock("../src/notes/store", () => ({
  getBackend: vi.fn(),
  refreshAccess: vi.fn(),
  refreshNotes: vi.fn(),
  setWriteCheck: vi.fn(),
  startNotes: vi.fn(),
}));
vi.mock("../src/notes/backend", () => ({ setBackendHooks: vi.fn() }));
vi.mock("../src/notes/recovery", () => ({ recoverNotes: vi.fn() }));
vi.mock("../src/platform", () => ({ getPlatform: vi.fn() }));
vi.mock("../src/collab/remote-status", () => ({
  remoteBlocksWrites: vi.fn(() => false),
  subscribeRemoteStatus: vi.fn(),
}));
vi.mock("../src/profiles/active", () => ({ names: () => ({ vaultLock: "postapad:vault" }) }));

/** Just enough of the lock manager: exclusive locks per name with the page (client) that holds them. */
class Locks {
  held = new Map<string, string>();
  request(name: string, a: unknown, b?: unknown): Promise<unknown> {
    const opts = (typeof a === "function" ? {} : a) as { ifAvailable?: boolean };
    const cb = (typeof a === "function" ? a : b) as (l: unknown) => unknown;
    if (this.held.has(name)) {
      if (opts.ifAvailable) return Promise.resolve(cb(null));
      return new Promise(() => undefined);
    }
    this.held.set(name, "this-page");
    return Promise.resolve(cb({ name })).finally(() => this.held.delete(name));
  }
  query() {
    return Promise.resolve({
      held: [...this.held].map(([name, clientId]) => ({ name, clientId, mode: "exclusive" })),
      pending: [],
    });
  }
}
const locks = new Locks();

let whileFree: (id: string, write: () => Promise<void>) => Promise<boolean>;
let lockName: (id: string) => string;
const ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

beforeAll(async () => {
  vi.stubGlobal("navigator", { locks });
  ({ whileFree } = await import("../src/notes/session"));
  ({ noteLockName: lockName } = await import("../src/windows/route"));
});
afterEach(() => {
  locks.held.delete(lockName(ID));
  calls.length = 0;
  fakeLocks.askIdle.mockReset();
  fakeLocks.askIdle.mockResolvedValue(false);
  fakeLocks.holds.mockReturnValue(false);
});

describe("recovery and the note lock", () => {
  it("writes in place into a free note, marked as work of this window", async () => {
    const write = vi.fn(() => {
      calls.push("write");
      return Promise.resolve();
    });
    expect(await whileFree(ID, write)).toBe(true);
    expect(calls).toEqual([`busy ${ID}`, "write", `idle ${ID}`]);
  });

  it("another tab edits the note but has typed nothing: the text still goes in place", async () => {
    locks.held.set(lockName(ID), "another-tab");
    fakeLocks.askIdle.mockResolvedValue(true);
    const write = vi.fn(() => Promise.resolve());
    expect(await whileFree(ID, write)).toBe(true);
    expect(fakeLocks.askIdle).toHaveBeenCalledWith(ID);
    expect(write).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([`busy ${ID}`, `idle ${ID}`]); // a take over meanwhile waits for the write
  });

  it("another tab that typed (or does not answer) keeps its note: the text becomes a copy", async () => {
    locks.held.set(lockName(ID), "another-tab");
    fakeLocks.askIdle.mockResolvedValue(false);
    const write = vi.fn(() => Promise.resolve());
    expect(await whileFree(ID, write)).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });
});
