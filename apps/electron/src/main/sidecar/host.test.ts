import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { SidecarHost, StartError, type FatalReason, type HostPorts } from "./host";

const fake = join(dirname(fileURLToPath(import.meta.url)), "fake-sidecar.mjs");
const ULID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

interface Rig {
  host: SidecarHost;
  frames: Map<number, Record<string, unknown>[]>;
  fatals: FatalReason[];
  timers: { fn: () => void; ms: number }[];
  /** The handshake timeout timers, kept apart from backoff and quit-grace timers. */
  handshakes: { fn: () => void; ms: number; cancelled: boolean }[];
  openings: [number, number][];
  /** The arguments of every sidecar spawn. */
  spawned: string[][];
  waitFor(windowId: number, pred: (f: Record<string, unknown>) => boolean): Promise<void>;
}

function rig(extraEnv: Record<string, string> = {}, cacheDir?: string): Rig {
  const spawned: string[][] = [];
  const frames = new Map<number, Record<string, unknown>[]>();
  const waiters: (() => void)[] = [];
  const fatals: FatalReason[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const handshakes: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const openings: [number, number][] = [];
  const ports: HostPorts = {
    frame: (w, f) => {
      frames.set(w, [...(frames.get(w) ?? []), f as Record<string, unknown>]);
      for (const x of waiters.splice(0)) x();
    },
    fatal: (r) => {
      fatals.push(r);
    },
    opening: (d, n) => {
      openings.push([d, n]);
    },
    log: { info: () => undefined, error: () => undefined },
  };
  const host = new SidecarHost(
    {
      bin: "unused",
      env: { ...process.env, ...extraEnv },
      cacheDir,
      setTimer: (fn, ms) => {
        if (ms === 60_000) {
          const h = { fn, ms, cancelled: false };
          handshakes.push(h);
          return () => {
            h.cancelled = true;
          };
        }
        timers.push({ fn, ms });
        return () => undefined;
      },
      spawnFn: (_bin, args, o) => {
        spawned.push(args);
        return spawn(process.execPath, [fake, ...args], o) as ReturnType<typeof spawn> as never;
      },
    },
    ports,
  );
  const waitFor = async (
    w: number,
    pred: (f: Record<string, unknown>) => boolean,
  ): Promise<void> => {
    for (;;) {
      if ((frames.get(w) ?? []).some(pred)) return;
      await new Promise<void>((r) => waiters.push(r));
    }
  };
  return { host, frames, fatals, timers, handshakes, openings, spawned, waitFor };
}

const isRes = (id: number) => (f: Record<string, unknown>) => f.t === "res" && f.id === id;

describe("sidecar host", () => {
  it("routes responses, progress and events with the renderer's ids, in order", async () => {
    const r = rig();
    await r.host.start("/v", false);
    const a = await r.host.open(1);
    const b = await r.host.open(2);
    expect(b.conn).not.toBe(a.conn);
    r.host.request(1, {
      id: 7,
      method: "write",
      params: { id: ULID, text: "x", expectedRev: "r0" },
    });
    r.host.request(2, {
      id: 7,
      method: "createMany",
      params: { items: [{ text: "a" }, { text: "b" }] },
    });
    await r.waitFor(1, isRes(7));
    await r.waitFor(2, isRes(7));
    const one = r.frames.get(1)!;
    // The event reaches the window before the response of the request that caused it.
    expect(one.map((f) => f.t)).toEqual(["evt", "res"]);
    expect(one[0]).toMatchObject({ cause: a.conn });
    expect(one[1]).toMatchObject({ id: 7, conn: a.conn, ok: true });
    const two = r.frames.get(2)!;
    expect(two.map((f) => f.t)).toEqual(["evt", "progress", "res"]);
    expect(two[2]).toMatchObject({ id: 7, conn: b.conn });
    await r.host.stop();
  });

  it("a progress frame of a long call re-arms the liveness clock", async () => {
    const run = async (progress: boolean): Promise<unknown> => {
      let clock = 1_000_000;
      const r = rig({ ...(progress ? { FAKE_VERIFY_PROGRESS: "1" } : {}) });
      (r.host as unknown as { now: () => number }).now = () => clock;
      await r.host.start("/v", false);
      await r.host.open(1);
      r.host.request(1, { id: 9, method: "verify", params: {} });
      if (progress) {
        clock += 59_000;
        await r.waitFor(1, (f) => f.t === "progress");
        clock += 59_000;
      } else {
        clock += 118_000;
      }
      r.host.checkLiveness();
      const pinged = (r.host as unknown as { pingSentAt: number | null }).pingSentAt;
      await r.host.stop();
      return pinged;
    };
    // Silent for two minutes: the host pings. With a progress frame 59 s ago it does not.
    expect(await run(false)).not.toBeNull();
    expect(await run(true)).toBeNull();
  });

  it("rejects bad requests in main without reaching the sidecar", async () => {
    const r = rig();
    await r.host.start("/v", false);
    await r.host.open(1);
    r.host.request(1, { id: 1, method: "$hello", params: {} });
    r.host.request(1, { id: 2, method: "read", params: { id: "not-a-ulid" } });
    r.host.request(1, { id: 4, method: "readForeign", params: { path: "/etc/passwd" } });
    await r.waitFor(1, isRes(4));
    const codes = new Map(
      r.frames
        .get(1)!
        .map((f) => [f.id as number, (f.error as { code: string } | undefined)?.code]),
    );
    expect(codes.get(1)).toBe("unknown-method");
    expect(codes.get(2)).toBe("bad-params");
    expect(codes.get(4)).toBe("bad-params");
    await r.host.stop();
  });

  it("limits requests in flight and duplicate ids", async () => {
    const r = rig();
    await r.host.start("/v", false);
    await r.host.open(1);
    for (const id of [1, 2, 3]) r.host.request(1, { id, method: "verify", params: {} });
    r.host.request(1, { id: 4, method: "verify", params: {} });
    r.host.request(1, { id: 1, method: "list", params: {} });
    await r.waitFor(1, isRes(1));
    const err = r.frames
      .get(1)!
      .map((f) => [f.id, (f.error as { code: string } | undefined)?.code]);
    expect(err).toContainEqual([4, "unavailable"]);
    const busy = r.frames.get(1)!.find((f) => f.id === 4);
    expect((busy?.error as { detail?: string }).detail).toBe("busy");
    expect(err).toContainEqual([1, "bad-frame"]);
    await r.host.stop();
  });

  it("fails in-flight requests as outcome-unknown on a crash and restarts with backoff", async () => {
    const r = rig();
    await r.host.start("/v", false);
    const s = await r.host.open(1);
    r.host.request(1, { id: 5, method: "create", params: { text: "CRASH" } });
    await r.waitFor(1, (f) => f.t === "link");
    const frames = r.frames.get(1)!;
    expect(frames[0]).toMatchObject({
      t: "res",
      id: 5,
      ok: false,
      error: { code: "unavailable", detail: "outcome-unknown" },
    });
    expect(frames[1]).toEqual({ t: "link", state: "down", epoch: 1 });
    expect(r.timers.map((t) => t.ms)).toEqual([1000]);
    r.host.request(1, { id: 6, method: "list", params: {} });
    await r.waitFor(1, isRes(6)); // refused while down
    expect(r.frames.get(1)!.at(-1)).toMatchObject({ ok: false, error: { code: "unavailable" } });
    r.timers[0]!.fn();
    await r.waitFor(1, (f) => f.t === "link" && f.state === "up");
    expect(r.frames.get(1)!.at(-1)).toEqual({ t: "link", state: "up", epoch: 2 });
    r.host.request(1, { id: 8, method: "list", params: {} });
    await r.waitFor(1, isRes(8));
    expect(r.frames.get(1)!.at(-1)).toMatchObject({ id: 8, conn: s.conn, ok: true });
    await r.host.stop();
  });

  it("starts the embedded server again, unchanged, after a crash restart, and not after a stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pp-serve-"));
    const log = join(dir, "serve.jsonl");
    const read = (): Record<string, unknown>[] =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l) as Record<string, unknown>)
        : [];
    const r = rig({ FAKE_SERVE_LOG: log });
    await expect(r.host.serve({ op: "status" })).rejects.toThrow("unavailable");
    await r.host.start("/v", false);
    await r.host.open(1);
    const start = { op: "start", bind: "127.0.0.1:8787", dataDir: "/data/v1" };
    await r.host.serve(start);
    r.host.request(1, { id: 5, method: "create", params: { text: "CRASH" } });
    await r.waitFor(1, (f) => f.t === "link");
    r.timers[0]!.fn();
    await r.waitFor(1, (f) => f.t === "link" && f.state === "up");
    // The repeat goes out after the restart's handshake; a status round trip orders the check after it.
    await r.host.serve({ op: "status" });
    expect(read()).toEqual([start, start, { op: "status" }]);
    // After a stop, a crash restart does not listen again.
    await r.host.serve({ op: "stop" });
    r.host.request(1, { id: 6, method: "create", params: { text: "CRASH" } });
    await r.waitFor(1, (f) => f.t === "link" && f.state === "down" && f.epoch === 2);
    r.timers.at(-1)!.fn();
    await r.waitFor(1, (f) => f.t === "link" && f.state === "up" && f.epoch === 3);
    await r.host.serve({ op: "status" });
    expect(read().map((p) => p.op)).toEqual(["start", "start", "status", "stop", "status"]);
    await r.host.stop();
  });

  it("does not restart after exit codes for an unavailable or locked vault", async () => {
    for (const [code, reason] of [
      ["3", "vault-unavailable"],
      ["4", "vault-locked"],
    ] as const) {
      const r = rig({ FAKE_EXIT_AT_START: code });
      await expect(r.host.start("/v", false)).rejects.toMatchObject({ reason });
      expect(r.timers).toEqual([]);
    }
  });

  it("gives up on a sidecar that never answers the first handshake", async () => {
    const r = rig({ FAKE_HANG: "1" });
    const started = r.host.start("/v", false);
    const err = started.catch((e: unknown) => e);
    await vi.waitFor(() => {
      expect(r.handshakes.length).toBe(1);
    });
    r.handshakes[0]!.fn();
    expect(await err).toMatchObject({ reason: "timeout" });
    expect(r.host.running).toBe(false);
    expect(r.fatals).toEqual([]);
  });

  it("restarts the handshake wait with every opening frame and forwards the progress", async () => {
    const r = rig({ FAKE_HANG: "1", FAKE_OPENING: "3" });
    const started = r.host.start("/v", false);
    const err = started.catch((e: unknown) => e);
    await vi.waitFor(() => {
      expect(r.openings).toEqual([
        [1, 3],
        [2, 3],
        [3, 3],
      ]);
    });
    // One timer from the start plus one per frame; only the last one is still armed.
    expect(r.handshakes.map((h) => h.ms)).toEqual([60_000, 60_000, 60_000, 60_000]);
    expect(r.handshakes.map((h) => h.cancelled)).toEqual([true, true, true, false]);
    // Quiet for a whole period after the last frame: the start fails.
    r.handshakes[3]!.fn();
    expect(await err).toMatchObject({ reason: "timeout" });
  });

  it("restarts the handshake wait with count-less frames and does not forward them", async () => {
    const r = rig({ FAKE_HANG: "1", FAKE_ALIVE: "3" });
    const started = r.host.start("/v", false);
    const err = started.catch((e: unknown) => e);
    await vi.waitFor(() => {
      expect(r.handshakes.length).toBe(4);
    });
    expect(r.handshakes.map((h) => h.cancelled)).toEqual([true, true, true, false]);
    expect(r.openings).toEqual([]);
    r.handshakes[3]!.fn();
    expect(await err).toMatchObject({ reason: "timeout" });
  });

  it("passes the cache folder to the sidecar", async () => {
    const r = rig({}, "/user/data/vault-cache");
    await r.host.start("/v", false);
    expect(r.spawned).toEqual([
      ["sidecar", "--vault", "/v", "--cache-dir", "/user/data/vault-cache"],
    ]);
  });

  it("tells the windows the link is dead when it stops for good", async () => {
    const r = rig();
    await r.host.start("/v", false);
    await r.host.open(1);
    // Four crashes are restarted, the fifth one stops for good.
    for (let i = 0; i < 4; i++) {
      r.host.request(1, { id: 10 + i, method: "create", params: { text: "CRASH" } });
      await vi.waitFor(() => {
        expect(r.timers.length).toBe(i + 1);
      });
      r.timers[i]!.fn();
      await r.waitFor(1, (f) => f.t === "link" && f.state === "up" && f.epoch === i + 2);
    }
    r.host.request(1, { id: 20, method: "create", params: { text: "CRASH" } });
    await r.waitFor(1, (f) => f.t === "link" && f.state === "dead");
    expect(r.fatals).toEqual(["too-many-crashes"]);
  });

  it("refuses a sidecar with another protocol version", async () => {
    const r = rig({ FAKE_API: "2" });
    await expect(r.host.start("/v", false)).rejects.toBeInstanceOf(StartError);
    expect(r.fatals).toEqual(["mismatch"]);
  });

  it("forwards a cancel only for cancellable methods", async () => {
    const r = rig();
    await r.host.start("/v", false);
    await r.host.open(1);
    r.host.request(1, { id: 1, method: "verify", params: {} });
    r.host.cancel(1, 1);
    r.host.cancel(1, 99); // unknown: ignored
    await r.host.stop();
    expect(r.fatals).toEqual([]);
  });

  it("locates a note and stops cleanly", async () => {
    const r = rig();
    await r.host.start("/v", false);
    expect(await r.host.locate(ULID)).toEqual({ path: "a/b.md", trashed: false });
    expect(r.host.info()).toEqual({ version: "9.9.9", api: 1 });
    await r.host.stop();
    expect(r.timers.length).toBe(1); // the quit grace timer, never fired
  });
});
