// Seeded fault injection for L0 links, on a virtual clock. Nothing here reads the wall clock or sleeps:
// a seed plus a profile fixes every loss, duplicate, delay, reordering and cut, so a failing seed
// reproduces on any machine at any speed.
//
// The random generator, the profile fields and presets, the cut schedule and the per-message decision
// follow the Rust chaos crate (SplitMix64, same salts, same number of draws per message), so a seed
// means the same schedule on both sides. Differences are deliberate and listed here:
//   - `truncate` (cut a frame short) exists only here. It draws from its own forked stream, so the
//     main stream stays aligned with the Rust one.
//   - Bandwidth is carried in the profile but not applied, as in the Rust in-process network.
//   - A cut closes the link on both ends (as a dropped WebSocket or data channel does); `partition`
//     is the silent kind that drops everything and closes nothing.

import type { Link, LinkKind, Off } from "../src";
import type { SessionClock } from "../src/session";

const MASK = (1n << 64n) - 1n;
const u64 = (x: bigint): bigint => x & MASK;

/** SplitMix64, identical to the Rust `Rng`. */
export class Rng {
  private state: bigint;

  constructor(seed: number | bigint) {
    this.state = u64(BigInt(seed));
  }

  nextU64(): bigint {
    this.state = u64(this.state + 0x9e3779b97f4a7c15n);
    let z = this.state;
    z = u64((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n);
    z = u64((z ^ (z >> 27n)) * 0x94d049bb133111ebn);
    return z ^ (z >> 31n);
  }

  /** Uniform in [0, 1). */
  nextF64(): number {
    return Number(this.nextU64() >> 11n) / 2 ** 53;
  }

  /** True with probability `p`; always consumes one draw. */
  chance(p: number): boolean {
    return this.nextF64() < p;
  }

  /** Uniform in the inclusive range [lo, hi]; always consumes one draw. */
  range(lo: number, hi: number): number {
    const r = this.nextU64();
    if (hi <= lo) return lo;
    return lo + Number(r % BigInt(hi - lo + 1));
  }

  /** An independent stream derived from this state and a salt. */
  fork(salt: number | bigint): Rng {
    const r = new Rng(0);
    r.state = u64(this.state ^ u64(BigInt(salt) * 0xd6e8feb86659fd93n));
    r.nextU64();
    return r;
  }
}

export type Pair = readonly [number, number];

/** Fault parameters; times in milliseconds, probabilities in 0..1. Same fields as the Rust `Profile`. */
export interface ChaosProfile {
  name: string;
  latencyMs: Pair;
  jitterMs: number;
  loss: number;
  dup: number;
  reorder: number;
  reorderExtraMs: Pair;
  disconnectEveryMs: Pair | null;
  disconnectForMs: Pair;
  /** One long outage as [start, length]. */
  outage: Pair | null;
  bandwidthBps: number | null;
  horizonMs: number;
  /** TS only: probability that a frame arrives cut short. */
  truncate: number;
}

const clean: ChaosProfile = {
  name: "clean",
  latencyMs: [0, 0],
  jitterMs: 0,
  loss: 0,
  dup: 0,
  reorder: 0,
  reorderExtraMs: [0, 0],
  disconnectEveryMs: null,
  disconnectForMs: [0, 0],
  outage: null,
  bandwidthBps: null,
  horizonMs: 600_000,
  truncate: 0,
};

/** Presets. `clean`, `standard` and `flaky` equal the Rust ones; the others are for tests here. */
export const PROFILES = {
  clean,
  standard: {
    ...clean,
    name: "standard",
    latencyMs: [20, 300],
    jitterMs: 30,
    loss: 0.03,
    dup: 0.01,
    reorder: 0.02,
    reorderExtraMs: [50, 400],
    disconnectEveryMs: [3_000, 15_000],
    disconnectForMs: [500, 10_000],
    outage: [30_000, 90_000],
    bandwidthBps: 256_000,
  },
  flaky: {
    ...clean,
    name: "flaky",
    latencyMs: [5, 60],
    disconnectEveryMs: [1_000, 4_000],
    disconnectForMs: [200, 1_500],
  },
  /** Heavy loss, duplication and reordering on a link that stays up. */
  lossy: {
    ...clean,
    name: "lossy",
    latencyMs: [5, 120],
    jitterMs: 40,
    loss: 0.2,
    dup: 0.1,
    reorder: 0.2,
    reorderExtraMs: [20, 400],
  },
  /** Standard cuts and loss plus frames cut short. */
  hostile: {
    ...clean,
    name: "hostile",
    latencyMs: [10, 150],
    jitterMs: 30,
    loss: 0.05,
    dup: 0.03,
    reorder: 0.05,
    reorderExtraMs: [30, 300],
    disconnectEveryMs: [2_000, 8_000],
    disconnectForMs: [300, 4_000],
    truncate: 0.02,
  },
} satisfies Record<string, ChaosProfile>;

export type ProfileName = keyof typeof PROFILES;

export interface Window {
  startMs: number;
  endMs: number;
}

/** Sorted cut windows for a seed: periodic disconnects up to the horizon plus the outage. */
export function windows(profile: ChaosProfile, seed: number | bigint): Window[] {
  const rng = new Rng(seed).fork(0x57494e44);
  const out: Window[] = [];
  if (profile.disconnectEveryMs) {
    const [lo, hi] = profile.disconnectEveryMs;
    let t = 0;
    for (;;) {
      t += rng.range(lo, hi);
      if (t >= profile.horizonMs) break;
      const len = rng.range(profile.disconnectForMs[0], profile.disconnectForMs[1]);
      out.push({ startMs: t, endMs: t + len });
      t += len;
    }
  }
  if (profile.outage)
    out.push({ startMs: profile.outage[0], endMs: profile.outage[0] + profile.outage[1] });
  return out.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

export const isDown = (ws: readonly Window[], tMs: number): boolean =>
  ws.some((w) => w.startMs <= tMs && tMs < w.endMs);

export type Fate =
  { drop: true } | { drop: false; delayMs: number; copies: 1 | 2; reordered: boolean };

/** The fate of one frame. Always consumes the same six draws, as in Rust. */
export function decide(profile: ChaosProfile, rng: Rng): Fate {
  const lost = rng.chance(profile.loss);
  const dup = rng.chance(profile.dup);
  const reordered = rng.chance(profile.reorder);
  const base = rng.range(profile.latencyMs[0], profile.latencyMs[1]);
  const jitter = rng.range(0, profile.jitterMs);
  const extra = rng.range(profile.reorderExtraMs[0], profile.reorderExtraMs[1]);
  if (lost) return { drop: true };
  return {
    drop: false,
    delayMs: base + jitter + (reordered ? extra : 0),
    copies: dup ? 2 : 1,
    reordered,
  };
}

interface Timer {
  at: number;
  order: number;
  fn: () => void;
}

/** Virtual time: moves only through `advanceTo`; due timers run in time order, ties in scheduling order. */
export class VirtualClock implements SessionClock {
  private t: number;
  private order = 0;
  private timers: Timer[] = [];

  constructor(start = 1_000_000) {
    this.t = start;
  }

  now(): number {
    return this.t;
  }

  setTimer(fn: () => void, ms: number): () => void {
    const timer: Timer = { at: this.t + Math.max(0, ms), order: this.order++, fn };
    this.timers.push(timer);
    return () => {
      const i = this.timers.indexOf(timer);
      if (i >= 0) this.timers.splice(i, 1);
    };
  }

  get pending(): number {
    return this.timers.length;
  }

  /** When the next timer is due, or null. */
  nextAt(): number | null {
    let best: number | null = null;
    for (const x of this.timers) if (best === null || x.at < best) best = x.at;
    return best;
  }

  /** Runs every timer due at or before `target` (including ones they schedule), then sets time to `target`. */
  advanceTo(target: number): void {
    for (;;) {
      let next: Timer | undefined;
      for (const x of this.timers) {
        if (x.at > target) continue;
        if (!next || x.at < next.at || (x.at === next.at && x.order < next.order)) next = x;
      }
      if (!next) break;
      this.timers.splice(this.timers.indexOf(next), 1);
      this.t = Math.max(this.t, next.at);
      next.fn();
    }
    this.t = Math.max(this.t, target);
  }
}

export interface ChaosStats {
  sent: number;
  delivered: number;
  dropped: number;
  duplicated: number;
  reordered: number;
  /** Lost because the network was cut or partitioned (at send or in flight). */
  cut: number;
  truncated: number;
  /** Links created by `connect`. */
  links: number;
}

export type Side = "a" | "b";
const other = (s: Side): Side => (s === "a" ? "b" : "a");

export interface ChaosLinkPair {
  a: Link;
  b: Link;
  /** True once both ends are closed or the pair was cut. */
  readonly closed: boolean;
  /** Both ends die at once (a broken connection). */
  cut(reason?: string): void;
  onClosed(listener: () => void): void;
}

export interface ChaosNetOptions {
  seed: number | bigint;
  profile: ChaosProfile;
  clock: VirtualClock;
}

/**
 * The seeded network behind every `ChaosLink` made by `connect()`: one random stream for all frames
 * (as in the Rust `SimNet`), one cut schedule, explicit partitions, and time taken from the clock.
 */
export class ChaosNet {
  readonly windows: readonly Window[];
  readonly stats: ChaosStats = {
    sent: 0,
    delivered: 0,
    dropped: 0,
    duplicated: 0,
    reordered: 0,
    cut: 0,
    truncated: 0,
    links: 0,
  };
  private readonly rng: Rng;
  private readonly truncRng: Rng;
  private readonly origin: number;
  private partitioned = false;
  private readonly watermark: Record<Side, number> = { a: 0, b: 0 };

  constructor(private readonly options: ChaosNetOptions) {
    this.rng = new Rng(options.seed).fork(0x4e455400);
    this.truncRng = new Rng(options.seed).fork(0x54524e43);
    this.windows = windows(options.profile, options.seed);
    this.origin = options.clock.now();
  }

  get profile(): ChaosProfile {
    return this.options.profile;
  }

  /** Milliseconds since the network was made. */
  now(): number {
    return this.options.clock.now() - this.origin;
  }

  /** Silently drops everything (and keeps links open) until `heal`. */
  partition(): void {
    this.partitioned = true;
  }

  heal(): void {
    this.partitioned = false;
  }

  isUp(): boolean {
    return this.upAt(this.now());
  }

  private upAt(t: number): boolean {
    return !this.partitioned && !isDown(this.windows, t);
  }

  /** Virtual clock time at which the network is next up (now if it is), or null while partitioned. */
  nextUpAt(): number | null {
    if (this.partitioned) return null;
    let t = this.now();
    for (let moved = true; moved;) {
      moved = false;
      for (const w of this.windows) {
        if (w.startMs <= t && t < w.endMs) {
          t = w.endMs;
          moved = true;
        }
      }
    }
    return this.options.clock.now() + (t - this.now());
  }

  /** A new link pair. It dies when the next cut window starts. */
  connect(kind: LinkKind = "memory"): ChaosLinkPair {
    this.stats.links++;
    const clock = this.options.clock;
    const dead: Record<Side, boolean> = { a: false, b: false };
    const bytesL: Record<Side, Set<(b: Uint8Array) => void>> = { a: new Set(), b: new Set() };
    const closeL: Record<Side, Set<(r: string) => void>> = { a: new Set(), b: new Set() };
    const closedL: (() => void)[] = [];
    let cancelDeath: (() => void) | null = null;

    const kill = (side: Side, reason: string): void => {
      if (dead[side]) return;
      dead[side] = true;
      for (const l of [...closeL[side]]) l(reason);
      if (dead.a && dead.b) {
        cancelDeath?.();
        for (const l of closedL) l();
      }
    };

    const deliverAt = (from: Side, delay: number, bytes: Uint8Array): void => {
      const to = other(from);
      const at = this.now() + delay;
      clock.setTimer(() => {
        if (!this.upAt(at)) {
          this.stats.cut++;
          return;
        }
        if (dead[to]) return;
        this.stats.delivered++;
        for (const l of [...bytesL[to]]) l(bytes.slice());
      }, delay);
    };

    const send = (from: Side, bytes: Uint8Array): void => {
      if (dead[from]) return;
      const s = this.stats;
      s.sent++;
      const fate = decide(this.profile, this.rng);
      if (!this.upAt(this.now())) {
        s.cut++;
        return;
      }
      if (fate.drop) {
        s.dropped++;
        return;
      }
      let delay = fate.delayMs;
      if (fate.reordered) s.reordered++;
      else {
        const at = Math.max(this.now() + delay, this.watermark[from]);
        this.watermark[from] = at;
        delay = at - this.now();
      }
      if (fate.copies > 1) s.duplicated++;
      for (let i = 0; i < fate.copies; i++) {
        let out = bytes;
        if (this.profile.truncate > 0 && this.truncRng.chance(this.profile.truncate)) {
          out = bytes.slice(0, this.truncRng.range(0, Math.max(0, bytes.length - 1)));
          s.truncated++;
        }
        deliverAt(from, delay, out);
      }
    };

    const end = (me: Side): Link => ({
      kind,
      send: (bytes) => {
        send(me, bytes);
      },
      onBytes(listener: (bytes: Uint8Array) => void): Off {
        bytesL[me].add(listener);
        return () => bytesL[me].delete(listener);
      },
      onClose(listener: (reason: string) => void): Off {
        closeL[me].add(listener);
        return () => closeL[me].delete(listener);
      },
      /** Local end dies now; the peer hears about it after what was already sent, as with a graceful close. */
      close: () => {
        if (dead[me]) return;
        kill(me, "closed");
        const you = other(me);
        if (dead[you]) return;
        const arrive = Math.max(this.watermark[me], this.now());
        clock.setTimer(() => {
          kill(you, "closed");
        }, arrive - this.now());
      },
    });

    const pair: ChaosLinkPair = {
      a: end("a"),
      b: end("b"),
      get closed() {
        return dead.a && dead.b;
      },
      cut(reason = "cut") {
        kill("a", reason);
        kill("b", reason);
      },
      onClosed(listener) {
        closedL.push(listener);
      },
    };

    const start = this.now();
    const next = this.windows.find((w) => w.startMs > start);
    if (next) {
      cancelDeath = clock.setTimer(() => {
        pair.cut("chaos-cut");
      }, next.startMs - start);
    }
    return pair;
  }
}
