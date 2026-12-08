// Convergence under chaos: the TypeScript hub with 2 to 5 clients over seeded `ChaosLink`s. 200 fixed seeds run in
// CI; `POSTAPAD_CHAOS_SEEDS=2000` runs more and `POSTAPAD_CHAOS_SEED=17` replays one. A failing seed prints its
// replay command. Virtual time only: the suite never sleeps.
import { describe, expect, it } from "vitest";
import { chaosSeeds, replayCommand, runChaos } from "./chaos-driver";

describe("hub convergence over a chaotic network", () => {
  it("is deterministic by seed", () => {
    const a = runChaos(7);
    const b = runChaos(7);
    expect(a.ok).toBe(true);
    expect(b).toEqual(a);
    expect(runChaos(8).hubText).not.toBe(a.hubText);
  });

  it("converges for every seed", () => {
    const seeds = chaosSeeds();
    const failures: string[] = [];
    const total = {
      dropped: 0,
      duplicated: 0,
      reordered: 0,
      cut: 0,
      links: 0,
      edits: 0,
      rebuilds: 0,
    };
    const started = Date.now();
    for (const seed of seeds) {
      const r = runChaos(seed);
      total.dropped += r.stats.dropped;
      total.duplicated += r.stats.duplicated;
      total.reordered += r.stats.reordered;
      total.cut += r.stats.cut;
      total.links += r.stats.links;
      total.edits += r.edits;
      total.rebuilds += r.rebuilds;
      if (!r.ok) {
        failures.push(
          `seed ${seed} (${r.clients} clients, ${r.profile}): ${r.reason}\n  replay: ${replayCommand(seed)}`,
        );
      }
    }
    expect(failures, failures.join("\n")).toEqual([]);
    // The seeds really exercised the faults and the policy changes (only meaningful for the full list).
    if (seeds.length >= 20) {
      expect(total.dropped).toBeGreaterThan(0);
      expect(total.duplicated).toBeGreaterThan(0);
      expect(total.reordered).toBeGreaterThan(0);
      expect(total.cut).toBeGreaterThan(0);
      expect(total.links).toBeGreaterThan(seeds.length * 2);
      expect(total.edits).toBeGreaterThan(seeds.length * 10);
    }
    // The CI budget is 30 s; the hard limit here only catches a hang.
    expect(Date.now() - started).toBeLessThan(120_000);
  }, 180_000);
});
