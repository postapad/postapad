// Fakes of the Durable Object API (storage, alarms, timers, hibernation sockets) for the shim tests.
import type { Deps, HostLike, SocketLike, StateLike, StorageLike } from "../src/relay-do.js";

export class FakeSocket implements SocketLike {
  sent: (string | ArrayBuffer | Uint8Array)[] = [];
  closed: { code?: number; reason?: string } | null = null;
  private attachment: unknown = null;
  send(data: string | ArrayBuffer | Uint8Array): void {
    if (this.closed) throw new Error("closed");
    this.sent.push(data);
  }
  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
  }
  serializeAttachment(value: unknown): void {
    this.attachment = structuredClone(value);
  }
  deserializeAttachment(): unknown {
    return structuredClone(this.attachment);
  }
}

/** Storage, timers and sockets that outlive the object instance, like the platform's. */
export class FakePlatform {
  data = new Map<string, unknown>();
  alarm: number | null = null;
  sockets: FakeSocket[] = [];
  /** One entry per written row, in order: `put:<key>`, `delete:<key>`, `setAlarm:<time>`. */
  log: string[] = [];
  timers: { ms: number; fn: () => void }[] = [];
  now = 1_000_000;

  /** Rows written so far (what the free plan counts). */
  get rowsWritten(): number {
    return this.log.length;
  }

  readonly storage: StorageLike = {
    get: async <T>(k: string) => this.data.get(k) as T | undefined,
    put: async (entries) => {
      for (const [k, v] of Object.entries(entries)) {
        this.log.push(`put:${k}`);
        this.data.set(k, v);
      }
    },
    delete: async (keys) => {
      for (const k of keys) {
        this.log.push(`delete:${k}`);
        this.data.delete(k);
      }
      return keys.length;
    },
    getAlarm: async () => this.alarm,
    setAlarm: async (t) => {
      this.log.push(`setAlarm:${t}`);
      this.alarm = t;
    },
  };

  /** Runs the timers that are pending (what happens when the save delay passes). */
  async runTimers(): Promise<void> {
    const due = this.timers.splice(0);
    for (const t of due) t.fn();
    await Promise.resolve();
    // The save runs on a promise chain; let it finish.
    for (let i = 0; i < 50; i++) await Promise.resolve();
  }

  /** A fresh object instance over the same storage and sockets: what a wake from hibernation is. */
  state(): StateLike {
    let pending: Promise<unknown> = Promise.resolve();
    return {
      storage: this.storage,
      acceptWebSocket: (ws) => {
        this.sockets.push(ws as FakeSocket);
      },
      getWebSockets: () => this.sockets.filter((s) => !s.closed),
      blockConcurrencyWhile: (fn) => {
        pending = pending.then(fn);
        return pending as never;
      },
    };
  }

  deps(createHost: Deps["createHost"]): Deps {
    return {
      createHost,
      now: () => this.now,
      newPair: () => ({ client: { client: true }, server: new FakeSocket() }),
      upgradeResponse: () => new Response(null, { status: 200 }),
      after: (ms, fn) => void this.timers.push({ ms, fn }),
    };
  }
}

/**
 * A tiny stand-in for the wasm host: echoes text frames, closes on "bye", deadline = last frame + 60 s.
 * Like the real one, its snapshot holds no clocks: only which connections exist.
 */
export class FakeHost implements HostLike {
  /** Extra characters at the front of the snapshot (to test chunking). */
  static pad = 0;
  private out: { kind: number; conn: number; text?: string; bytes?: Uint8Array; code?: number }[] =
    [];
  private next = 1;
  private conns_ = new Set<number>();
  private seen = new Map<number, number>();
  constructor(
    readonly snapshotIn: string | null,
    private readonly platform: FakePlatform,
  ) {
    if (snapshotIn) {
      const s = JSON.parse(snapshotIn) as { next: number; conns: number[] };
      this.next = s.next + 1_000; // a restored host skips ahead, like the real one
      this.conns_ = new Set(s.conns);
    }
  }
  snapshot(): string {
    return JSON.stringify({
      pad: "x".repeat(FakeHost.pad),
      next: this.next,
      conns: [...this.conns_],
    });
  }
  rebase(now: number): void {
    for (const c of this.conns_) this.seen.set(c, now);
  }
  /** Like the core: last seen rounded down to 10 s. */
  seen_mark(conn: number): number {
    const t = this.seen.get(conn);
    return t === undefined || !this.conns_.has(conn) ? -1 : Math.floor(t / 10_000) * 10_000;
  }
  restore_seen(now: number, conn: number, _opened: number, mark: number): void {
    if (this.conns_.has(conn)) this.seen.set(conn, Math.min(mark + 10_000, now));
  }
  conns(): Float64Array {
    return Float64Array.from(this.conns_);
  }
  deadline(): number {
    if (this.conns_.size === 0) return -1;
    return Math.min(...[...this.conns_].map((c) => this.seen.get(c) ?? 0)) + 60_000;
  }
  open(now: number): number {
    const id = this.next++;
    this.conns_.add(id);
    this.seen.set(id, now);
    this.out = [];
    return id;
  }
  text(now: number, conn: number, text: string): number {
    this.out = [];
    if (!this.conns_.has(conn)) return 0;
    this.seen.set(conn, now);
    if (text === "bye") {
      this.conns_.delete(conn);
      this.out.push({ kind: 2, conn, code: 1000 });
    } else {
      this.out.push({ kind: 0, conn, text: `echo:${text}` });
    }
    return this.out.length;
  }
  binary(now: number, conn: number, bytes: Uint8Array): number {
    this.out = [{ kind: 1, conn, bytes }];
    this.seen.set(conn, now);
    return 1;
  }
  closed(_now: number, conn: number): number {
    this.out = [];
    this.conns_.delete(conn);
    return 0;
  }
  tick(now: number): number {
    this.out = [];
    for (const c of [...this.conns_]) {
      if (now - (this.seen.get(c) ?? 0) >= 60_000) {
        this.conns_.delete(c);
        this.out.push({ kind: 2, conn: c, code: 1000 });
      }
    }
    return this.out.length;
  }
  out_len = () => this.out.length;
  out_kind = (i: number) => this.out[i]?.kind ?? 255;
  out_conn = (i: number) => this.out[i]?.conn ?? -1;
  out_text = (i: number) => this.out[i]?.text ?? "";
  out_bytes = (i: number) => this.out[i]?.bytes ?? new Uint8Array();
  out_code = (i: number) => this.out[i]?.code ?? 0;
  /** Used by tests to see that the host never saw a platform clock directly. */
  get clock(): number {
    return this.platform.now;
  }
}
