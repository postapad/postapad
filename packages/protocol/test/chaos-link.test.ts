// The chaos network itself: reproducible by seed, the same random stream as the Rust chaos crate, and
// each fault does what it says.
import { describe, expect, it } from "vitest";
import {
  ChaosNet,
  type ChaosProfile,
  PROFILES,
  Rng,
  VirtualClock,
  decide,
  windows,
} from "./chaos-link";

const u8 = (...n: number[]): Uint8Array => Uint8Array.from(n);

function trial(seed: number, profile: ChaosProfile) {
  const clock = new VirtualClock();
  const net = new ChaosNet({ seed, profile, clock });
  const pair = net.connect();
  const got: number[] = [];
  pair.b.onBytes((b) => got.push(b[0]!));
  let closed: string | null = null;
  pair.b.onClose((r) => (closed = r));
  for (let i = 0; i < 200; i++) {
    pair.a.send(u8(i));
    clock.advanceTo(clock.now() + 50);
  }
  clock.advanceTo(clock.now() + 700_000);
  return { got, stats: { ...net.stats }, closed };
}

describe("Rng", () => {
  it("is SplitMix64 (known first output for seed 0)", () => {
    expect(new Rng(0).nextU64()).toBe(0xe220a8397b1dcdafn);
  });
  it("same seed, same stream; ranges are inclusive and bounded", () => {
    const a = new Rng(7);
    const b = new Rng(7);
    for (let i = 0; i < 100; i++) expect(a.nextU64()).toBe(b.nextU64());
    const r = new Rng(1);
    for (let i = 0; i < 1000; i++) {
      const v = r.range(5, 9);
      expect(v).toBeGreaterThanOrEqual(5);
      expect(v).toBeLessThanOrEqual(9);
    }
    expect(r.range(4, 4)).toBe(4);
    expect(new Rng(3).fork(1).nextU64()).not.toBe(new Rng(3).fork(2).nextU64());
  });
});

describe("schedule", () => {
  it("windows are reproducible, sorted and include the outage", () => {
    const p = PROFILES.standard;
    const w = windows(p, 42);
    expect(windows(p, 42)).toEqual(w);
    expect(windows(p, 43)).not.toEqual(w);
    for (let i = 1; i < w.length; i++)
      expect(w[i]!.startMs).toBeGreaterThanOrEqual(w[i - 1]!.startMs);
    expect(w.some((x) => x.startMs === 30_000 && x.endMs === 120_000)).toBe(true);
  });
  it("the clean profile never faults", () => {
    const r = new Rng(9);
    for (let i = 0; i < 1000; i++)
      expect(decide(PROFILES.clean, r)).toEqual({
        drop: false,
        delayMs: 0,
        copies: 1,
        reordered: false,
      });
    expect(windows(PROFILES.clean, 9)).toEqual([]);
  });
});

describe("ChaosLink", () => {
  it("same seed, same outcome; another seed differs", () => {
    for (const seed of [1, 2, 3])
      expect(trial(seed, PROFILES.standard)).toEqual(trial(seed, PROFILES.standard));
    expect(trial(1, PROFILES.standard).got).not.toEqual(trial(2, PROFILES.standard).got);
  });

  it("the standard profile loses, duplicates, reorders and cuts", () => {
    // Seed 10's first cut window opens while frames are still in flight (seed 5's opens after the
    // last send, so it never cut anything).
    const { stats, got } = trial(10, PROFILES.standard);
    expect(stats.dropped).toBeGreaterThan(0);
    expect(stats.duplicated).toBeGreaterThan(0);
    expect(stats.reordered).toBeGreaterThan(0);
    expect(stats.cut).toBeGreaterThan(0);
    expect(got.length).toBeLessThan(200 + stats.duplicated);
  });

  it("a clean link is lossless and in order", () => {
    const { got, closed } = trial(1, PROFILES.clean);
    expect(got).toEqual(Array.from({ length: 200 }, (_, i) => i));
    expect(closed).toBeNull();
  });

  it("a cut window closes the link on both ends and drops what was in flight", () => {
    const clock = new VirtualClock();
    const profile: ChaosProfile = {
      ...PROFILES.clean,
      latencyMs: [100, 100],
      outage: [1_000, 5_000],
    };
    const net = new ChaosNet({ seed: 1, profile, clock });
    const pair = net.connect();
    const reasons: string[] = [];
    pair.a.onClose((r) => reasons.push(`a:${r}`));
    pair.b.onClose((r) => reasons.push(`b:${r}`));
    const got: number[] = [];
    pair.b.onBytes((b) => got.push(b[0]!));
    pair.a.send(u8(1));
    clock.advanceTo(clock.now() + 950);
    pair.a.send(u8(2));
    clock.advanceTo(clock.now() + 1_000);
    expect(got).toEqual([1]);
    expect(reasons.sort()).toEqual(["a:chaos-cut", "b:chaos-cut"]);
    expect(pair.closed).toBe(true);
    expect(net.isUp()).toBe(false);
    clock.advanceTo(clock.now() + 5_000);
    expect(net.isUp()).toBe(true);
    expect(net.nextUpAt()).toBe(clock.now());
  });

  it("a partition drops silently and heals", () => {
    const clock = new VirtualClock();
    const net = new ChaosNet({ seed: 1, profile: PROFILES.clean, clock });
    const pair = net.connect();
    const got: number[] = [];
    pair.b.onBytes((b) => got.push(b[0]!));
    net.partition();
    pair.a.send(u8(1));
    clock.advanceTo(clock.now() + 10);
    expect(pair.closed).toBe(false);
    expect(net.nextUpAt()).toBeNull();
    net.heal();
    pair.a.send(u8(2));
    clock.advanceTo(clock.now() + 10);
    expect(got).toEqual([2]);
  });

  it("a graceful close still delivers what was sent, then tells the peer", () => {
    const clock = new VirtualClock();
    const profile: ChaosProfile = { ...PROFILES.clean, latencyMs: [50, 50] };
    const net = new ChaosNet({ seed: 1, profile, clock });
    const pair = net.connect();
    const events: string[] = [];
    pair.b.onBytes((b) => events.push(`bytes${b[0]}`));
    pair.b.onClose(() => events.push("b-closed"));
    pair.a.onClose(() => events.push("a-closed"));
    pair.a.send(u8(1));
    pair.a.close();
    pair.a.send(u8(2));
    clock.advanceTo(clock.now() + 100);
    expect(events).toEqual(["a-closed", "bytes1", "b-closed"]);
    expect(pair.closed).toBe(true);
  });

  it("truncated frames are shorter and leave the main stream aligned", () => {
    const base = trial(4, { ...PROFILES.lossy });
    const cut = trial(4, { ...PROFILES.lossy, truncate: 0.5 });
    expect(cut.stats.truncated).toBeGreaterThan(0);
    expect({ ...cut.stats, truncated: 0 }).toEqual(base.stats);
  });
});
