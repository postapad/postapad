// The sidecar host: spawns `postapad sidecar`, speaks the line protocol (docs/SIDECAR.md),
// routes frames between windows and the process on one ordered stream, and handles crashes and shutdown.
// No Electron import: the windows are reached through `HostPorts`, so tests can drive it with a fake process.
import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptions } from "node:child_process";
import {
  CANCELLABLE_METHODS,
  DEFAULT_LIMITS,
  SIDECAR_API,
  decodeSidecarFrame,
  encodeRequest,
  type AnyMethodName,
  type HelloResult,
  type SidecarFrame,
} from "@postapad/sidecar-client";
import type { LogFields } from "../log";
import { LineOverflowError, LineSplitter } from "./lines";
import { RestartPolicy } from "./restart";
import { checkRendererRequest } from "./validate";

export type FatalReason =
  "mismatch" | "usage" | "vault-unavailable" | "vault-locked" | "too-many-crashes";

export interface HostPorts {
  /** One frame to one window, on its ordered frame channel. */
  frame(windowId: number, frame: unknown): void;
  /** The sidecar will not be restarted automatically. */
  fatal(reason: FatalReason): void;
  /** The vault is being opened: `done` of `total` files are accounted for. */
  opening(done: number, total: number): void;
  log: {
    info(event: string, fields?: LogFields): void;
    error(event: string, fields?: LogFields): void;
  };
}

export interface HostOptions {
  bin: string;
  cwd?: string;
  env: NodeJS.ProcessEnv;
  /** Absolute folder for the sidecar's device-local scan cache (`--cache-dir`); outside every vault. */
  cacheDir?: string;
  now?: () => number;
  /**
   * How long the first `$hello` may stay without any sign of progress (the start, or the last `opening`
   * frame) before the start fails with `timeout`. Default 60 s.
   */
  handshakeMs?: number;
  /** Starts a one-shot timer and returns its cancel function. Used for restart backoff and the quit grace. */
  setTimer?: (fn: () => void, ms: number) => () => void;
  spawnFn?: (bin: string, args: string[], options: SpawnOptions) => ChildProcessWithoutNullStreams;
}

export interface HostSession {
  conn: number;
  epoch: number;
  hello: HelloResult;
}

export class StartError extends Error {
  constructor(readonly reason: FatalReason | "failed" | "timeout") {
    super(reason);
  }
}

interface Pending {
  windowId: number;
  id: number;
  conn: number;
  method: string;
  at: number;
}

const STDERR_MAX = 4096;
const QUIT_GRACE_MS = 5000;
const HANDSHAKE_MS = 60_000;
const SLOW_REQUEST_MS = 250;
const PING_AFTER_MS = 60_000;
const DEAD_AFTER_MS = 30_000;

/** The only variables the sidecar sees (SystemRoot, TEMP, TMP, PATH on Windows; PATH, TMPDIR elsewhere). */
export function minimalEnv(env: NodeJS.ProcessEnv, platform: string): NodeJS.ProcessEnv {
  const keys = platform === "win32" ? ["SystemRoot", "TEMP", "TMP", "PATH"] : ["PATH", "TMPDIR"];
  const out: NodeJS.ProcessEnv = {};
  for (const k of keys) {
    const v = env[k] ?? (platform === "win32" ? env[k.toUpperCase()] : undefined);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function fatalOfExit(code: number | null): FatalReason {
  return code === 4 ? "vault-locked" : code === 3 ? "vault-unavailable" : "usage";
}

export function errorFrame(
  id: number,
  conn: number,
  code: string,
  message: string,
  detail?: string,
): unknown {
  const error: Record<string, unknown> = { code, message };
  if (detail !== undefined) error.detail = detail;
  return { t: "res", id, conn, ok: false, error };
}

export class SidecarHost {
  private readonly now: () => number;
  private onOpeningFrame: (() => void) | null = null;
  private readonly setTimer: (fn: () => void, ms: number) => () => void;
  private readonly spawnFn: NonNullable<HostOptions["spawnFn"]>;
  private readonly policy = new RestartPolicy();

  private root = "";
  private create = false;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private gen = 0;
  private state: "idle" | "starting" | "up" | "down" | "stopping" | "stopped" = "idle";
  private starting = false;
  private cancelTimer: (() => void) | null = null;
  private hello: HelloResult | null = null;
  private epoch = 1;
  private nextWire = 1;
  private nextConn = 1;
  private readonly conns = new Map<number, number>();
  private readonly pending = new Map<number, Pending>();
  private readonly byWindow = new Map<number, Map<number, number>>();
  private readonly hostPending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  /** The last `$serve` start that succeeded, repeated after a crash restart (never widened); null when off. */
  private serving: Readonly<Record<string, unknown>> | null = null;
  private lastFrameAt = 0;
  private pingSentAt: number | null = null;
  private exitWaiters: (() => void)[] = [];
  private droppedStderr = 0;

  constructor(
    private readonly opts: HostOptions,
    private readonly ports: HostPorts,
  ) {
    this.now = opts.now ?? Date.now;
    this.setTimer =
      opts.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        return () => {
          clearTimeout(t);
        };
      });
    this.spawnFn =
      opts.spawnFn ?? ((bin, args, o) => spawn(bin, args, o) as ChildProcessWithoutNullStreams);
  }

  get running(): boolean {
    return this.state === "up";
  }

  info(): { version: string; api: number } | null {
    return this.hello ? { version: this.hello.version, api: this.hello.sidecarApi } : null;
  }

  limits(): HelloResult["limits"] {
    return this.hello?.limits ?? DEFAULT_LIMITS;
  }

  /** Starts the first process for `root`. Rejects with a `StartError` when the vault cannot be served. */
  async start(root: string, create: boolean): Promise<void> {
    this.root = root;
    this.create = create;
    this.state = "starting";
    this.starting = true;
    try {
      await this.launch();
    } catch (e) {
      this.state = "stopped";
      if (e instanceof StartError) throw e;
      const reason = this.lastExit === null ? "failed" : fatalOfExit(this.lastExit);
      throw new StartError(
        this.lastExit === 2 || this.lastExit === 3 || this.lastExit === 4 ? reason : "failed",
      );
    } finally {
      this.starting = false;
    }
    this.policy.onHealthy();
    this.state = "up";
    this.ports.log.info("sidecar-up", { version: this.hello?.version ?? "" });
  }

  /** Opens (or re-opens) a window's connection. */
  async open(windowId: number): Promise<HostSession> {
    if (this.state !== "up" || !this.hello) throw new Error("backend-unavailable");
    this.closeConn(windowId);
    const conn = this.nextConn++;
    await this.hostCall("$open", { conn });
    this.conns.set(windowId, conn);
    return { conn, epoch: this.epoch, hello: this.hello };
  }

  closeConn(windowId: number): void {
    const conn = this.conns.get(windowId);
    if (conn === undefined) return;
    this.conns.delete(windowId);
    for (const wire of this.byWindow.get(windowId)?.values() ?? []) this.pending.delete(wire);
    this.byWindow.delete(windowId);
    if (this.state === "up") void this.hostCall("$close", { conn }).catch(() => undefined);
  }

  /** A renderer request that already passed the envelope check. */
  request(windowId: number, req: { id: number; method: string; params: unknown }): void {
    const conn = this.conns.get(windowId);
    const reply = (code: string, message: string, detail?: string): void => {
      this.ports.frame(windowId, errorFrame(req.id, conn ?? 0, code, message, detail));
    };
    if (conn === undefined || this.state !== "up" || !this.hello) {
      reply("unavailable", "storage engine is not running", "sidecar-exited");
      return;
    }
    const mine = this.byWindow.get(windowId) ?? new Map<number, number>();
    if (mine.has(req.id)) {
      reply("bad-frame", "request id is already in flight");
      return;
    }
    const check = checkRendererRequest(req, this.hello.limits);
    if (!check.ok) {
      this.ports.log.error("request-rejected", { rule: check.rule });
      reply(check.code, "the request was rejected");
      return;
    }
    if (mine.size >= this.hello.limits.maxInFlightPerConn) {
      reply("unavailable", "too many requests in flight", "busy");
      return;
    }
    const wire = this.nextWire++;
    mine.set(req.id, wire);
    this.byWindow.set(windowId, mine);
    this.pending.set(wire, { windowId, id: req.id, conn, method: req.method, at: this.now() });
    this.write(
      encodeRequest({
        id: wire,
        conn,
        method: req.method as AnyMethodName,
        params: req.params as never,
      }),
    );
  }

  /** Cancels a cancellable request on the renderer's behalf (a renderer cannot send host methods). */
  cancel(windowId: number, id: number): void {
    const wire = this.byWindow.get(windowId)?.get(id);
    const p = wire === undefined ? undefined : this.pending.get(wire);
    const conn = this.conns.get(windowId);
    if (wire === undefined || !p || conn === undefined || this.state !== "up") return;
    if (!(CANCELLABLE_METHODS as readonly string[]).includes(p.method)) return;
    void this.hostCall("$cancel", { conn, id: wire }).catch(() => undefined);
  }

  /**
   * `$serve` (remote access, docs/SIDECAR.md section 7.3). Rejects with the engine's error code as message. A
   * successful `start` is repeated as it was when the engine restarts after a crash; `stop` forgets it.
   */
  async serve(params: Readonly<Record<string, unknown>>): Promise<unknown> {
    if (this.state !== "up") throw new Error("unavailable");
    const result = await this.hostCall("$serve", params);
    if (params.op === "start") this.serving = { ...params };
    else if (params.op === "stop") this.serving = null;
    return result;
  }

  locate(noteId: string): Promise<{ path: string; trashed: boolean }> {
    return this.hostCall("$locate", { id: noteId }) as Promise<{ path: string; trashed: boolean }>;
  }

  resolve(path: string): Promise<{ id: string | null }> {
    return this.hostCall("$resolve", { path }) as Promise<{ id: string | null }>;
  }

  /** Liveness: called on a coarse interval by the owner. Not a correctness mechanism. */
  checkLiveness(): void {
    if (this.state !== "up" || this.pending.size === 0) {
      this.pingSentAt = null;
      return;
    }
    const idle = this.now() - this.lastFrameAt;
    if (this.pingSentAt === null) {
      if (idle >= PING_AFTER_MS) {
        this.pingSentAt = this.now();
        void this.hostCall("$ping", {}).catch(() => undefined);
      }
    } else if (this.now() - this.pingSentAt >= DEAD_AFTER_MS && idle >= DEAD_AFTER_MS) {
      this.ports.log.error("sidecar-unresponsive", {});
      this.proc?.kill();
    }
  }

  /** Closes stdin, waits up to 5 s for the process, then kills it. */
  async stop(): Promise<void> {
    this.cancelTimer?.();
    this.cancelTimer = null;
    const proc = this.proc;
    if (!proc || this.state === "stopped" || this.state === "idle") {
      this.state = "stopped";
      return;
    }
    this.state = "stopping";
    await new Promise<void>((resolve) => {
      let finished = false;
      const done = (): void => {
        if (finished) return;
        finished = true;
        cancel();
        resolve();
      };
      const cancel = this.setTimer(() => {
        proc.kill();
      }, QUIT_GRACE_MS);
      this.exitWaiters.push(done);
      try {
        proc.stdin.end();
      } catch {
        proc.kill();
      }
    });
    this.state = "stopped";
  }

  // ---- process handling ----

  private async launch(): Promise<void> {
    const gen = ++this.gen;
    const args = [
      "sidecar",
      "--vault",
      this.root,
      ...(this.create ? ["--create"] : []),
      ...(this.opts.cacheDir ? ["--cache-dir", this.opts.cacheDir] : []),
    ];
    const proc = this.spawnFn(this.opts.bin, args, {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      ...(this.opts.cwd ? { cwd: this.opts.cwd } : {}),
      env: this.opts.env,
    });
    this.proc = proc;
    this.hello = null;
    this.lastFrameAt = this.now();
    this.pingSentAt = null;
    const out = new LineSplitter(DEFAULT_LIMITS.maxFrameBytes);
    const err = new LineSplitter(STDERR_MAX);
    proc.stdin.on("error", () => undefined); // a dead child: the close handler reports it
    proc.stdout.on("data", (chunk: Buffer) => {
      if (gen !== this.gen) return;
      let lines: string[];
      try {
        lines = out.push(chunk);
      } catch (e) {
        if (e instanceof LineOverflowError) this.violation(gen);
        return;
      }
      for (const line of lines) {
        if (gen !== this.gen) return;
        this.onLine(gen, line);
      }
    });
    proc.stderr.on("data", (chunk: Buffer) => {
      try {
        for (const line of err.push(chunk)) this.onStderr(gen, line);
      } catch {
        this.droppedStderr += 1;
      }
    });
    proc.on("error", () => {
      this.onEnd(gen, null);
    });
    proc.on("close", (code) => {
      this.onEnd(gen, code);
    });
    this.ports.log.info("sidecar-spawned", {});

    const t0 = this.now();
    const hello = (await this.handshake(gen, proc)) as HelloResult;
    this.ports.log.info("sidecar-hello", { ms: this.now() - t0 });
    if (hello.sidecarApi < SIDECAR_API || hello.sidecarApi > SIDECAR_API) {
      this.ports.log.error("sidecar-api-mismatch", { api: hello.sidecarApi });
      this.state = "stopped";
      this.gen += 1; // later events of this process are ignored
      try {
        proc.stdin.end();
      } catch {
        /* already gone */
      }
      this.failAll();
      this.broadcast({ t: "link", state: "dead", epoch: this.epoch });
      this.ports.fatal("mismatch");
      throw new StartError("mismatch");
    }
    this.hello = hello;
    for (const conn of this.conns.values()) await this.hostCall("$open", { conn });
  }

  /** The first `$hello`; a sidecar that never answers is killed and the start fails with `timeout`. */
  private async handshake(gen: number, proc: ChildProcessWithoutNullStreams): Promise<unknown> {
    let cancel: () => void = () => undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      const fire = (): void => {
        if (gen !== this.gen) return;
        this.ports.log.error("sidecar-handshake-timeout", {});
        this.gen += 1; // later events of this process are ignored
        this.proc = null;
        try {
          proc.kill();
        } catch {
          /* already gone */
        }
        reject(new StartError("timeout")); // settles the race before failAll rejects the hello
        this.failAll();
      };
      // The sidecar opens (scans) the vault before it reads its first request. While it reads files it
      // sends `opening` frames; each one restarts the wait, so a large vault never times out while it
      // makes progress and a stuck sidecar is given up on after one quiet period.
      const wait = this.opts.handshakeMs ?? HANDSHAKE_MS;
      cancel = this.setTimer(fire, wait);
      this.onOpeningFrame = () => {
        cancel();
        cancel = this.setTimer(fire, wait);
      };
    });
    try {
      return await Promise.race([
        this.hostCall("$hello", {
          client: "postapad-desktop/0.1.0",
          accept: { min: SIDECAR_API, max: SIDECAR_API },
        }),
        timeout,
      ]);
    } finally {
      this.onOpeningFrame = null;
      cancel();
    }
  }

  private onStderr(gen: number, line: string): void {
    if (gen !== this.gen) return;
    if (line.length > STDERR_MAX) {
      this.droppedStderr += 1;
      return;
    }
    try {
      const v = JSON.parse(line) as { level?: unknown; msg?: unknown };
      if (typeof v.level === "string" && typeof v.msg === "string") {
        const fields = { level: v.level.slice(0, 8), msg: v.msg.slice(0, 200) };
        if (v.level === "error" || v.level === "warn") this.ports.log.error("sidecar-log", fields);
        else this.ports.log.info("sidecar-log", fields);
        return;
      }
    } catch {
      /* fall through */
    }
    this.droppedStderr += 1;
  }

  private onLine(gen: number, line: string): void {
    const frame = decodeSidecarFrame(line);
    if (frame === null) {
      this.violation(gen);
      return;
    }
    this.lastFrameAt = this.now();
    this.pingSentAt = null;
    this.route(frame, line);
  }

  /** Frames are handled synchronously in stdout order, so every window sees them in sidecar order. */
  private route(frame: SidecarFrame, line: string): void {
    switch (frame.t) {
      case "res": {
        if (frame.id === null) {
          this.ports.log.error("sidecar-unattributed-error", {
            code: frame.ok ? "ok" : frame.error.code,
          });
          return;
        }
        const host = this.hostPending.get(frame.id);
        if (host) {
          this.hostPending.delete(frame.id);
          if (frame.ok) host.resolve(frame.result);
          else host.reject(new Error(frame.error.code));
          return;
        }
        const p = this.pending.get(frame.id);
        if (!p) return; // its window is gone
        this.pending.delete(frame.id);
        this.byWindow.get(p.windowId)?.delete(p.id);
        const ms = this.now() - p.at;
        if (ms >= SLOW_REQUEST_MS) {
          this.ports.log.info("sidecar-slow-request", { method: p.method, ms, len: line.length });
        }
        this.ports.frame(p.windowId, { ...frame, id: p.id, conn: p.conn } as unknown);
        return;
      }
      case "progress": {
        const p = this.pending.get(frame.id);
        if (p) this.ports.frame(p.windowId, { ...frame, id: p.id, conn: p.conn });
        return;
      }
      case "opening":
        // Any `opening` frame is a sign of life. A frame without a count (`total` 0) only says the
        // sidecar is still working, so it re-arms the timer and is not shown.
        this.onOpeningFrame?.();
        if (frame.total > 0) this.ports.opening(frame.done, frame.total);
        return;
      case "evt":
      case "status":
        this.broadcast(frame);
        return;
    }
  }

  /** One frame to every window that has a connection. */
  private broadcast(frame: unknown): void {
    for (const windowId of this.conns.keys()) this.ports.frame(windowId, frame);
  }

  private violation(gen: number): void {
    if (gen !== this.gen) return;
    this.ports.log.error("sidecar-protocol-violation", {});
    this.proc?.kill();
  }

  private onEnd(gen: number, code: number | null): void {
    if (gen !== this.gen) return;
    this.gen += 1;
    this.proc = null;
    const waiters = this.exitWaiters.splice(0);
    this.ports.log.info("sidecar-exited", { code });
    if (this.state === "stopping" || this.state === "stopped") {
      this.failAll();
      for (const w of waiters) w();
      return;
    }
    this.failAll();
    this.lastExit = code;
    if (this.starting) return; // the handshake fails; the caller of `launch` decides what follows
    this.state = "down";
    this.broadcast({ t: "link", state: "down", epoch: this.epoch });
    this.afterCrash(code);
  }

  private lastExit: number | null = null;

  /** Restart with backoff, or stop for good (exit codes 2-4, too many crashes). */
  private afterCrash(code: number | null): void {
    const d = this.policy.onCrash(this.now(), code);
    if (d.action === "stop") {
      this.state = "stopped";
      this.broadcast({ t: "link", state: "dead", epoch: this.epoch });
      this.ports.fatal(d.reason === "too-many-crashes" ? "too-many-crashes" : fatalOfExit(code));
      return;
    }
    this.cancelTimer = this.setTimer(() => {
      this.cancelTimer = null;
      void this.restart();
    }, d.delayMs);
  }

  private async restart(): Promise<void> {
    if (this.state !== "down") return;
    this.state = "starting";
    this.starting = true;
    try {
      await this.launch();
    } catch {
      if ((this.state as string) === "stopped") return; // an API mismatch already ended it
      this.state = "down";
      this.afterCrash(this.lastExit);
      return;
    } finally {
      this.starting = false;
    }
    this.policy.onHealthy();
    this.epoch += 1;
    this.state = "up";
    this.ports.log.info("sidecar-restarted", { epoch: this.epoch });
    if (this.serving) {
      // The same address and data folder as before the crash: a restart never widens what the user chose.
      const params = this.serving;
      void this.hostCall("$serve", params).catch((e: unknown) => {
        this.serving = null;
        this.ports.log.error("sidecar-serve-restart-failed", {
          code: e instanceof Error ? e.message : "failed",
        });
      });
    }
    this.broadcast({ t: "link", state: "up", epoch: this.epoch });
  }

  /** Every request in flight ends as outcome-unknown; host calls fail. */
  private failAll(): void {
    for (const p of this.pending.values()) {
      this.ports.frame(
        p.windowId,
        errorFrame(p.id, p.conn, "unavailable", "storage engine stopped", "outcome-unknown"),
      );
    }
    this.pending.clear();
    this.byWindow.clear();
    for (const h of this.hostPending.values()) h.reject(new Error("sidecar-exited"));
    this.hostPending.clear();
  }

  private hostCall(method: AnyMethodName, params: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const wire = this.nextWire++;
      this.hostPending.set(wire, { resolve, reject });
      this.write(encodeRequest({ id: wire, conn: 0, method, params } as never));
    });
  }

  private write(line: string): void {
    // Node queues writes in memory and never drops them; a slow sidecar only delays the pipe.
    try {
      this.proc?.stdin.write(line);
    } catch {
      /* the close handler reports a dead process */
    }
  }
}
