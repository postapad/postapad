// Seeded property tests for sessions over chaos links: per-channel exactly-once in-order delivery,
// completion under bounded loss, and a clean close. Fixed seeds, virtual time only. The rig in
// chaos-rig.ts is endpoint-agnostic, so a transfer property can join `chaosSessions` later.
import { describe, expect, it } from "vitest";
import { SessionClosedError } from "../src";
import { type ProfileName, PROFILES, Rng } from "./chaos-link";
import { type ChaosSessions, chaosSessions } from "./chaos-rig";
import { text, utf8 } from "./session-helpers";

const SEEDS = 200;
const NAMES: ProfileName[] = ["standard", "flaky", "lossy", "hostile"];
/** Virtual time a run may take; every profile's cuts end by its horizon (10 minutes). */
const BUDGET_MS = 3_600_000;
const CHANNELS = [
  { name: "transfer", count: 20 },
  { name: "sync", count: 10 },
] as const;

type Dir = "ab" | "ba";

interface Workload {
  expected: Record<Dir, Record<string, string[]>>;
  got: Record<Dir, Record<string, string[]>>;
  ids: Record<Dir, Record<string, string[]>>;
  /** Deliveries on a side whose session had already closed (must stay empty). */
  afterClose: string[];
  outcomes: Promise<unknown>[];
  acked: () => number;
  total: number;
}

/** Schedules sends at seeded virtual times in the first minute; records what each side should receive. */
function startWorkload(s: ChaosSessions, seed: number): Workload {
  const w = new Rng(seed).fork(0x574f524b);
  const empty = (): Record<string, string[]> => ({ transfer: [], sync: [] });
  const wl: Workload = {
    expected: { ab: empty(), ba: empty() },
    got: { ab: empty(), ba: empty() },
    ids: { ab: empty(), ba: empty() },
    afterClose: [],
    outcomes: [],
    acked: () => 0,
    total: 0,
  };
  let acked = 0;
  wl.acked = () => acked;
  const ends = { ab: { from: s.a, to: s.b }, ba: { from: s.b, to: s.a } };
  for (const dir of ["ab", "ba"] as const) {
    for (const { name, count } of CHANNELS) {
      ends[dir].to.channel(name).onMessage((m, id) => {
        if (ends[dir].to.state === "closed") wl.afterClose.push(`${dir} ${name} ${id}`);
        wl.got[dir][name]!.push(text(m));
        wl.ids[dir][name]!.push(id);
      });
      for (let i = 0; i < count; i++) {
        const at = w.range(0, 60_000);
        const pad = "x".repeat(w.range(0, 1500));
        const body = `${dir}-${name}-${i}-${pad}`;
        wl.total++;
        s.rig.clock.setTimer(() => {
          wl.expected[dir][name]!.push(body);
          wl.outcomes.push(
            ends[dir].from
              .channel(name)
              .send(utf8(body))
              .then(
                () => {
                  acked++;
                },
                (e: unknown) => e,
              ),
          );
        }, at);
      }
    }
  }
  return wl;
}

const received = (wl: Workload): number =>
  (["ab", "ba"] as const).reduce(
    (n, d) => n + CHANNELS.reduce((m, c) => m + wl.got[d][c.name]!.length, 0),
    0,
  );

describe("sessions over chaos links", () => {
  // Fixed keys: the initiator role is part of the schedule, so a seed must not depend on random keys.
  const keys = { ka: new Uint8Array(32).fill(1), kb: new Uint8Array(32).fill(2) };
  const totals = { dropped: 0, duplicated: 0, reordered: 0, cut: 0, truncated: 0, links: 0 };

  for (const name of NAMES) {
    const seeds = Array.from({ length: SEEDS }, (_, i) => i + 1).filter(
      (seed) => NAMES[seed % NAMES.length] === name,
    );
    it(`${name}: exactly once, in order per channel, completes, closes cleanly (${seeds.length} seeds)`, async () => {
      for (const seed of seeds) {
        const ctx = `profile ${name} seed ${seed}`;
        const s = chaosSessions(seed, PROFILES[name], keys);
        const wl = startWorkload(s, seed);

        // Eventual completion: everything delivered and acknowledged within the virtual budget.
        const ok = await s.rig.runUntil(
          () => received(wl) >= wl.total && wl.acked() >= wl.total,
          BUDGET_MS,
        );
        expect(ok, `${ctx}: not complete after ${s.rig.elapsed} ms`).toBe(true);

        // Exactly once and in order, per channel and direction; message ids are unique.
        for (const dir of ["ab", "ba"] as const) {
          for (const { name: ch, count } of CHANNELS) {
            expect(wl.got[dir][ch], `${ctx} ${dir} ${ch}`).toEqual(wl.expected[dir][ch]);
            expect(wl.expected[dir][ch]!.length).toBe(count);
            expect(new Set(wl.ids[dir][ch]).size, `${ctx} ${dir} ${ch} ids`).toBe(count);
          }
        }
        expect(await Promise.all(wl.outcomes), ctx).toEqual(wl.outcomes.map(() => undefined));
        // The last acknowledgement may ride on a fresh link's hello: the sender is open then, while the
        // receiver opens once the sender's hello reaches it. Both must get there.
        await s.rig.runUntil(() => s.a.state === "open" && s.b.state === "open", BUDGET_MS);
        expect(s.a.state, ctx).toBe("open");
        expect(s.b.state, ctx).toBe("open");

        // Clean close: a seeded side closes with a send still unanswered. That send is already on the
        // wire when `close()` runs, so the peer may deliver it (once, before it hears the close) while
        // the sender is told it failed; nothing else may arrive, and nothing at all once a side closed.
        const closer = seed % 2 === 0 ? s.a : s.b;
        const peer = closer === s.a ? s.b : s.a;
        const late = closer
          .channel("sync")
          .send(utf8("never answered"))
          .then(
            () => "acked" as const,
            (e: unknown) => e,
          );
        const closerDir = closer === s.a ? "ab" : "ba";
        const peerGot = CHANNELS.map((x) => wl.got[closerDir][x.name]!.length);
        closer.close();
        await s.rig.runUntil(() => !s.rig.live && peer.closeReason !== null, 120_000);
        s.rig.stop();
        expect(closer.state, ctx).toBe("closed");
        expect(closer.closeReason, ctx).toBe("closed");
        expect(await late, ctx).toBeInstanceOf(SessionClosedError);
        // The close frame is sent once, so on a lossy link the peer may not have heard of it; it
        // must never claim a different reason, and an open session over a dead link is not allowed.
        expect([null, "peer-closed"], ctx).toContain(peer.closeReason);
        if (!s.rig.live) expect(peer.state, ctx).not.toBe("open");
        expect(wl.afterClose, `${ctx}: nothing delivered after close`).toEqual([]);
        const lateGot = wl.got[closerDir].sync!.slice(peerGot[1]);
        expect([[], ["never answered"]], `${ctx}: only the late send, at most once`).toContainEqual(
          lateGot,
        );
        expect(wl.got[closerDir].transfer!.length, ctx).toBe(peerGot[0]);

        const st = s.rig.net.stats;
        totals.dropped += st.dropped;
        totals.duplicated += st.duplicated;
        totals.reordered += st.reordered;
        totals.cut += st.cut;
        totals.truncated += st.truncated;
        totals.links += st.links;
      }
    }, 120_000);
  }

  it("a close over a clean link reaches the peer", async () => {
    for (const seed of [1, 2, 3]) {
      const s = chaosSessions(seed, PROFILES.clean, keys);
      const wl = startWorkload(s, seed);
      await s.rig.runUntil(() => wl.acked() >= wl.total, BUDGET_MS);
      s.a.close();
      await s.rig.runUntil(() => s.b.closeReason !== null, 60_000);
      expect(s.b.closeReason, `seed ${seed}`).toBe("peer-closed");
      expect(s.b.state).toBe("closed");
      expect(s.rig.live).toBe(false);
    }
  });

  it("the seeds really exercised the faults", () => {
    expect(totals.dropped).toBeGreaterThan(0);
    expect(totals.duplicated).toBeGreaterThan(0);
    expect(totals.reordered).toBeGreaterThan(0);
    expect(totals.cut).toBeGreaterThan(0);
    expect(totals.truncated).toBeGreaterThan(0);
    expect(totals.links).toBeGreaterThan(SEEDS);
  });
});
