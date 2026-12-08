// The Durable Object that owns one relay. All rules live in the wasm core; this file only
//   - restores the core from storage when the object wakes,
//   - feeds it WebSocket events (Hibernation API),
//   - saves what must survive a restart, write-behind: a few seconds after something changed and
//     only if it differs from what is stored (the free plan allows 100,000 written rows a day, and
//     clocks, message buckets and reply caches change with every frame, so they are not saved),
//   - keeps each connection's clocks in its socket attachment (opening time and a coarse activity
//     mark that moves at most once per ten seconds), which survives hibernation without a storage
//     write, and hands them back to the core on wake so a silent client still times out,
//   - turns the core's next deadline into a Durable Object alarm, moving it only earlier or when it fires.
//
// A pending save timer keeps the object in memory, so the object cannot hibernate with unsaved
// changes; a crash or a deploy loses at most the last few seconds (a code that was just allocated,
// a seat that was just taken), and clients retry or rejoin.
//
// No logging: frames, room codes, tokens and addresses are never printed.

/** The part of the wasm `RelayHost` this file uses (a fake in tests). */
export interface HostLike {
  snapshot(): string;
  rebase(now: number): void;
  seen_mark(conn: number): number;
  restore_seen(now: number, conn: number, opened: number, mark: number): void;
  conns(): ArrayLike<number>;
  deadline(): number;
  open(now: number, ip: string): number;
  text(now: number, conn: number, text: string): number;
  binary(now: number, conn: number, bytes: Uint8Array): number;
  closed(now: number, conn: number): number;
  tick(now: number): number;
  out_len(): number;
  out_kind(i: number): number;
  out_conn(i: number): number;
  out_text(i: number): string;
  out_bytes(i: number): Uint8Array;
  out_code(i: number): number;
}

export interface SocketLike {
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

export interface StorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  /** Several rows in one atomic write. */
  put(entries: Record<string, unknown>): Promise<void>;
  delete(keys: string[]): Promise<number>;
  getAlarm(): Promise<number | null>;
  setAlarm(time: number): Promise<void>;
}

export interface StateLike {
  storage: StorageLike;
  acceptWebSocket(ws: SocketLike): void;
  getWebSockets(): SocketLike[];
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
}

export interface RelayEnv {
  /** Settings document (JSON), a plain Worker variable. */
  RELAY_CONFIG?: string;
  /** SHA-256 hashes of accepted tokens in hex, comma or newline separated (a Worker secret). */
  RELAY_TOKEN_HASHES?: string;
}

export interface Deps {
  createHost(config: string, tokenHashes: string, snapshot: string | null): HostLike;
  now(): number;
  newPair(): { client: unknown; server: SocketLike };
  upgradeResponse(client: unknown): Response;
  /** Runs `fn` once after `ms` (a timer; it keeps the object awake until it fires). */
  after(ms: number, fn: () => void): void;
}

/** Storage rows: `state` holds the number of chunks, `state:<i>` the chunks of the saved state. */
export const STATE_KEY = "state";
/** Largest saved chunk, in characters (well under the size limit of one stored value). */
export const CHUNK_CHARS = 32_000;
/** How long after a change the state is saved. */
export const FLUSH_MS = 5_000;
/** WebSocket close code "service restart": the client reconnects and rejoins. */
export const CLOSE_RESTART = 1012;
/** Header the Worker sets (and overwrites if a client sent it) to pass the peer address. */
export const IP_HEADER = "x-postapad-ip";

type Action =
  | { kind: "send"; conn: number; text: string }
  | { kind: "forward"; conn: number; bytes: Uint8Array }
  | { kind: "close"; conn: number; code: number };

/** Socket attachment: connection id, opening time, coarse activity mark (`seen_mark`). */
interface Attachment {
  c: number;
  o?: number;
  s?: number;
}

function attachmentOf(ws: SocketLike): Attachment | null {
  const a = ws.deserializeAttachment() as { c?: unknown; o?: unknown; s?: unknown } | null;
  if (!a || typeof a.c !== "number") return null;
  const out: Attachment = { c: a.c };
  if (typeof a.o === "number") out.o = a.o;
  if (typeof a.s === "number") out.s = a.s;
  return out;
}

function connOf(ws: SocketLike): number | null {
  return attachmentOf(ws)?.c ?? null;
}

/** True when `origin` (the request's Origin header, if any) may connect under `allowed`. */
export function originAllowed(origin: string | null, allowed: string | undefined): boolean {
  const list = (allowed ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o !== "");
  if (list.length === 0 || origin === null) return true;
  return list.includes(origin);
}

function chunksOf(snap: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < snap.length; i += CHUNK_CHARS) out.push(snap.slice(i, i + CHUNK_CHARS));
  return out.length > 0 ? out : [""];
}

export class RelayDOBase {
  private host!: HostLike;
  /** The chunks as stored, to write only the ones that changed. */
  private stored: string[] = [];
  private lastAlarm: number | null = null;
  private dirty = false;
  private flushArmed = false;
  private flushing: Promise<void> = Promise.resolve();
  private readonly ready: Promise<void>;

  constructor(
    private readonly ctx: StateLike,
    env: RelayEnv,
    private readonly deps: Deps,
  ) {
    // Loads before any event is delivered. A stored state that cannot be read throws here, so the
    // object fails loudly instead of starting empty and dropping every held seat.
    this.ready = ctx.blockConcurrencyWhile(async () => {
      const snap = await this.load();
      this.lastAlarm = await ctx.storage.getAlarm();
      this.host = deps.createHost(env.RELAY_CONFIG ?? "", env.RELAY_TOKEN_HASHES ?? "", snap);
      await this.reconcile(snap !== null);
    });
  }

  private async load(): Promise<string | null> {
    const n = await this.ctx.storage.get<number>(STATE_KEY);
    if (n === undefined) return null;
    const parts: string[] = [];
    for (let i = 0; i < n; i++) {
      const c = await this.ctx.storage.get<string>(`${STATE_KEY}:${i}`);
      if (typeof c !== "string") throw new Error("stored relay state is incomplete");
      parts.push(c);
    }
    this.stored = parts;
    return parts.join("");
  }

  /**
   * After a wake: the saved state may be a few seconds older than the sockets. Connections the core
   * knows but that have no socket are closed in the core (their seats are held for a resume);
   * sockets the core does not know are closed, and their clients reconnect and rejoin.
   */
  private async reconcile(restored: boolean): Promise<void> {
    const now = this.deps.now();
    if (restored) this.host.rebase(now);
    const live = new Map<number, SocketLike>();
    const marks = new Map<number, Attachment>();
    for (const ws of this.ctx.getWebSockets()) {
      const a = attachmentOf(ws);
      if (a === null) closeSocket(ws, CLOSE_RESTART);
      else {
        live.set(a.c, ws);
        marks.set(a.c, a);
      }
    }
    const known = new Set<number>(Array.from(this.host.conns()));
    for (const [c, ws] of live) if (!known.has(c)) closeSocket(ws, CLOSE_RESTART);
    // The clocks continue from the marks, not from the wake (a dead client still times out).
    if (restored)
      for (const [c, a] of marks)
        if (known.has(c) && a.o !== undefined && a.s !== undefined)
          this.host.restore_seen(now, c, a.o, a.s);
    let any = false;
    for (const c of known)
      if (!live.has(c)) {
        this.host.closed(now, c);
        any = true;
        await this.perform(this.drain());
      }
    if (any) this.changed();
  }

  private drain(): Action[] {
    const h = this.host;
    const out: Action[] = [];
    for (let i = 0; i < h.out_len(); i++) {
      const conn = h.out_conn(i);
      switch (h.out_kind(i)) {
        case 0:
          out.push({ kind: "send", conn, text: h.out_text(i) });
          break;
        case 1:
          out.push({ kind: "forward", conn, bytes: h.out_bytes(i) });
          break;
        case 2:
          out.push({ kind: "close", conn, code: h.out_code(i) });
          break;
      }
    }
    return out;
  }

  /** Something may have changed: save soon (once per FLUSH_MS at most). */
  private changed(): void {
    this.dirty = true;
    if (this.flushArmed) return;
    this.flushArmed = true;
    this.deps.after(FLUSH_MS, () => {
      this.flushArmed = false;
      void this.flush();
    });
  }

  /** Saves the state if it differs from what is stored; only the chunks that changed are written. */
  flush(): Promise<void> {
    this.flushing = this.flushing.then(async () => {
      await this.ready;
      if (!this.dirty) return;
      this.dirty = false;
      const next = chunksOf(this.host.snapshot());
      const puts: Record<string, unknown> = {};
      next.forEach((c, i) => {
        if (this.stored[i] !== c) puts[`${STATE_KEY}:${i}`] = c;
      });
      if (next.length !== this.stored.length) puts[STATE_KEY] = next.length;
      if (Object.keys(puts).length > 0) await this.ctx.storage.put(puts);
      const stale: string[] = [];
      for (let i = next.length; i < this.stored.length; i++) stale.push(`${STATE_KEY}:${i}`);
      if (stale.length > 0) await this.ctx.storage.delete(stale);
      this.stored = next;
    });
    // A failed save is retried at the next change; the next event also arms the timer again.
    this.flushing = this.flushing.catch(() => {
      this.changed();
    });
    return this.flushing;
  }

  /** Moves the alarm earlier when the core wants it earlier; it is moved later only when it fires. */
  private async syncAlarm(): Promise<void> {
    const d = this.host.deadline();
    if (d < 0) return;
    if (this.lastAlarm === null || d < this.lastAlarm) {
      await this.ctx.storage.setAlarm(d);
      this.lastAlarm = d;
    }
  }

  private async perform(actions: Action[]): Promise<void> {
    if (actions.length === 0) return;
    const sockets = new Map<number, SocketLike>();
    for (const ws of this.ctx.getWebSockets()) {
      const c = connOf(ws);
      if (c !== null) sockets.set(c, ws);
    }
    for (const a of actions) {
      const ws = sockets.get(a.conn);
      if (!ws) continue;
      try {
        if (a.kind === "send") ws.send(a.text);
        else if (a.kind === "forward") ws.send(a.bytes);
        else closeSocket(ws, a.code);
      } catch {
        // The peer is already gone; its close event reaches the core.
      }
    }
  }

  /** Performs the actions, arms a save and keeps the alarm early enough. */
  private async finish(actions: Action[]): Promise<void> {
    this.changed();
    await this.perform(actions);
    await this.syncAlarm();
  }

  async fetch(request: Request): Promise<Response> {
    await this.ready;
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket expected", { status: 426 });
    }
    const { client, server } = this.deps.newPair();
    const now = this.deps.now();
    const conn = this.host.open(now, request.headers.get(IP_HEADER) ?? "");
    const mark = this.host.seen_mark(conn);
    server.serializeAttachment(mark < 0 ? { c: conn } : { c: conn, o: now, s: mark });
    this.ctx.acceptWebSocket(server);
    await this.finish(this.drain());
    return this.deps.upgradeResponse(client);
  }

  async webSocketMessage(ws: SocketLike, message: string | ArrayBuffer): Promise<void> {
    await this.ready;
    const a = attachmentOf(ws);
    if (a === null) {
      closeSocket(ws, 1011);
      return;
    }
    const conn = a.c;
    const now = this.deps.now();
    if (typeof message === "string") this.host.text(now, conn, message);
    else this.host.binary(now, conn, new Uint8Array(message));
    const actions = this.drain();
    // The mark moves at most once per step; an attachment is kept with the socket, not in storage.
    const mark = this.host.seen_mark(conn);
    if (mark >= 0 && mark !== a.s) {
      try {
        ws.serializeAttachment({ c: conn, o: a.o ?? now, s: mark });
      } catch {
        // The socket is already closing; its close event reaches the core.
      }
    }
    await this.finish(actions);
  }

  async webSocketClose(ws: SocketLike): Promise<void> {
    await this.gone(ws);
  }

  async webSocketError(ws: SocketLike): Promise<void> {
    await this.gone(ws);
  }

  private async gone(ws: SocketLike): Promise<void> {
    await this.ready;
    const conn = connOf(ws);
    if (conn !== null) {
      this.host.closed(this.deps.now(), conn);
      await this.finish(this.drain());
    }
    closeSocket(ws, 1000);
  }

  /** Runs the time limits that came due. */
  async alarm(): Promise<void> {
    await this.ready;
    // The alarm that just fired is gone; read what the platform has now instead of assuming.
    this.lastAlarm = await this.ctx.storage.getAlarm();
    this.host.tick(this.deps.now());
    await this.finish(this.drain());
  }
}

function closeSocket(ws: SocketLike, code: number): void {
  try {
    ws.close(code, "");
  } catch {
    try {
      ws.close(1000, "");
    } catch {
      // Already closed.
    }
  }
}
