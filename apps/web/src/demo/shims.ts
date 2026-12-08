// In-page replacements for the browser stores the app uses, installed before any module reads them (boot.ts).
// Nothing here touches the real stores of the origin: two demos on one page (or a demo and the site around it) must
// neither see each other's data nor leave anything behind. Each page gets its own state, gone when the page goes.

/** A `Storage` over a Map, pre-seeded. */
export class MemoryStorage implements Storage {
  private readonly map = new Map<string, string>();

  constructor(seed: Readonly<Record<string, string>> = {}) {
    for (const [k, v] of Object.entries(seed)) this.map.set(k, v);
  }
  get length(): number {
    return this.map.size;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  clear(): void {
    this.map.clear();
  }
  [name: string]: unknown;
}

interface Waiter {
  mode: LockMode;
  run: () => void;
}
interface LockState {
  exclusive: boolean;
  holders: number;
  queue: Waiter[];
}

const abortError = (): DOMException =>
  new DOMException("The lock request was aborted", "AbortError");

/** An in-page `LockManager`: exclusive and shared locks, `ifAvailable`, a queue in request order. */
export class MemoryLocks {
  private readonly locks = new Map<string, LockState>();

  private state(name: string): LockState {
    let s = this.locks.get(name);
    if (!s) this.locks.set(name, (s = { exclusive: false, holders: 0, queue: [] }));
    return s;
  }

  private free(s: LockState, mode: LockMode): boolean {
    return s.holders === 0 || (mode === "shared" && !s.exclusive && s.queue.length === 0);
  }

  request(
    name: string,
    a: LockOptions | LockGrantedCallback<unknown>,
    b?: LockGrantedCallback<unknown>,
  ): Promise<unknown> {
    const options: LockOptions = typeof a === "function" ? {} : a;
    const callback = typeof a === "function" ? a : b!;
    const mode: LockMode = options.mode ?? "exclusive";
    const s = this.state(name);
    // Taking a lock from its holder cannot happen in a page that has no other window: say so, never queue forever.
    if (options.steal)
      return Promise.reject(
        new DOMException("Stealing a lock is not supported", "NotSupportedError"),
      );
    const { signal } = options;
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
      const grant = (): void => {
        s.holders += 1;
        s.exclusive = mode === "exclusive";
        const done = (): void => {
          s.holders -= 1;
          if (s.holders === 0) s.exclusive = false;
          this.next(s);
        };
        let result: Promise<unknown>;
        try {
          result = Promise.resolve(callback({ name, mode }));
        } catch (err) {
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the callback's own rejection, passed on as the real LockManager does
          result = Promise.reject(err);
        }
        result.then(
          (v) => {
            done();
            resolve(v);
          },
          (e: unknown) => {
            done();
            // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- as above
            reject(e);
          },
        );
      };
      if (this.free(s, mode)) grant();
      else if (options.ifAvailable) {
        Promise.resolve(callback(null)).then(resolve, reject);
      } else {
        const waiter: Waiter = {
          mode,
          run: () => {
            signal?.removeEventListener("abort", onAbort);
            grant();
          },
        };
        const onAbort = (): void => {
          s.queue.splice(s.queue.indexOf(waiter), 1);
          reject(abortError());
          this.next(s);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        s.queue.push(waiter);
      }
    });
  }

  private next(s: LockState): void {
    while (s.queue.length > 0) {
      const w = s.queue[0]!;
      if (!(s.holders === 0 || (w.mode === "shared" && !s.exclusive))) return;
      s.queue.shift();
      w.run();
      if (w.mode === "exclusive") return;
    }
  }

  query(): Promise<LockManagerSnapshot> {
    const held: LockInfo[] = [];
    const pending: LockInfo[] = [];
    for (const [name, s] of this.locks) {
      for (let i = 0; i < s.holders; i++)
        held.push({ name, mode: s.exclusive ? "exclusive" : "shared" });
      for (const w of s.queue) pending.push({ name, mode: w.mode });
    }
    return Promise.resolve({ held, pending });
  }
}

/** A `BroadcastChannel` that reaches only the other channels of the same name in this page. */
export function makeChannelClass(): typeof BroadcastChannel {
  const bus = new Map<string, Set<MemoryChannel>>();
  class MemoryChannel extends EventTarget {
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onmessageerror: ((ev: MessageEvent) => void) | null = null;
    private closed = false;
    constructor(readonly name: string) {
      super();
      const set = bus.get(name) ?? new Set<MemoryChannel>();
      set.add(this);
      bus.set(name, set);
    }
    postMessage(message: unknown): void {
      if (this.closed) throw new DOMException("Channel is closed", "InvalidStateError");
      const copy = structuredClone(message);
      for (const other of bus.get(this.name) ?? []) {
        if (other === this || other.closed) continue;
        queueMicrotask(() => {
          if (other.closed) return;
          const ev = new MessageEvent("message", { data: copy });
          other.onmessage?.(ev);
          other.dispatchEvent(ev);
        });
      }
    }
    close(): void {
      this.closed = true;
      bus.get(this.name)?.delete(this);
    }
  }
  return MemoryChannel;
}

/** An `indexedDB` that never opens: the app falls back to its in-memory paths. */
export function makeIndexedDbStub(): IDBFactory {
  const fail = (): IDBOpenDBRequest => {
    const req = new EventTarget() as unknown as IDBOpenDBRequest & Record<string, unknown>;
    const error = new DOMException("Storage is turned off in the demo", "UnknownError");
    Object.defineProperty(req, "error", { value: error });
    Object.defineProperty(req, "readyState", { value: "done" });
    queueMicrotask(() => {
      const ev = new Event("error", { cancelable: true });
      (req.onerror as ((e: Event) => void) | null | undefined)?.call(req, ev);
      req.dispatchEvent(ev);
    });
    return req;
  };
  return {
    open: fail,
    deleteDatabase: fail,
    databases: () => Promise.resolve([]),
    cmp: (a: unknown, b: unknown) => (a === b ? 0 : String(a) < String(b) ? -1 : 1),
  };
}

/** `navigator.storage` without `getDirectory`: no file system access, no persistence request. */
export const storageManagerStub = {
  persist: () => Promise.resolve(false),
  persisted: () => Promise.resolve(false),
  estimate: () => Promise.resolve({ usage: 0, quota: 0 }),
};

function define(target: object, name: string, value: unknown): void {
  try {
    Object.defineProperty(target, name, { value, configurable: true, writable: true });
  } catch {
    /* checked right after, by installShims */
  }
}

/**
 * Replaces the stores of this page. Call once, before anything reads them. Fails closed: when a replacement did not
 * take effect (a locked-down browser), it throws before the app starts, so nothing could reach a real store.
 */
export function installShims(seed: { local: Record<string, string> }): void {
  const wanted: [object, string, unknown][] = [
    [window, "localStorage", new MemoryStorage(seed.local)],
    [window, "sessionStorage", new MemoryStorage()],
    [window, "indexedDB", makeIndexedDbStub()],
    [window, "BroadcastChannel", makeChannelClass()],
    [navigator, "locks", new MemoryLocks()],
    [navigator, "storage", storageManagerStub],
  ];
  for (const [target, name, value] of wanted) define(target, name, value);
  const failed = wanted
    .filter(([target, name, value]) => (target as Record<string, unknown>)[name] !== value)
    .map(([, name]) => name);
  if (failed.length > 0)
    throw new Error(`The demo could not replace: ${failed.join(", ")}. It will not start.`);
}
