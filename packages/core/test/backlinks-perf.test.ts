// Backlink index budget at 10k notes: build about 50 ms, one update about 1 ms (best of 15 runs for the
// build, median for the others, so a busy machine does not fail the test).
// Every budget is relative to a calibration workload timed in the same test, right before the measurement,
// so a uniformly slow machine (or one under load) scales both sides and the test stays meaningful.
import { describe, expect, it } from "vitest";
import { createBacklinkIndex, findLinks, splitNoteSource, type LinkSource } from "../src/index";
import { generateNotes } from "../../../fixtures/perf/generate";

const COUNT = 10_000;
// Build budget in calibration units (see calibrationMs): about 50 ms on the reference
// machine, where the calibration takes about 13 ms and the build about 11 to 14 ms.
const RATIO = 4;
// One update plus a lookup: about 1 ms on the reference machine (calibration about 13 ms), with headroom.
const UPDATE_RATIO = 0.25;
// brokenFrom for one note: far below 50 ms on the reference machine; 4 calibrations is about 50 ms there.
const BROKEN_RATIO = 4;
const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

// Fixed CPU workload (sort 200k pseudo-random numbers), best of 5 runs.
function calibrationMs(): number {
  let best = Infinity;
  for (let r = 0; r < 5; r++) {
    const xs = new Float64Array(200_000);
    let seed = 42;
    for (let i = 0; i < xs.length; i++) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      xs[i] = seed;
    }
    const t0 = performance.now();
    xs.sort();
    best = Math.min(best, performance.now() - t0);
  }
  return best;
}

function sources(): LinkSource[] {
  const notes = generateNotes(COUNT);
  const ids = notes.map((n) => /^---\nid: ([0-9A-Z]{26})\n/.exec(n.text)![1]!);
  const titles = notes.map((n) => /^# (.*)$/m.exec(splitNoteSource(n.text).body)![1]!);
  // Each note links to three others: by id, by title, and to a title nobody has.
  return notes.map((n, i) => {
    const body = `${splitNoteSource(n.text).body}[[${ids[(i * 7 + 1) % COUNT]}|x]] [[${titles[(i * 13 + 5) % COUNT]}]] [[nowhere ${i}]]\n`;
    return {
      key: ids[i]!,
      id: ids[i]! as LinkSource["id"],
      title: titles[i]!,
      trashed: false,
      links: findLinks(body).notes,
    };
  });
}

describe("backlink index at 10k notes", () => {
  const all = sources();

  it("builds in under 50 ms, scaled to this machine's calibration speed", () => {
    const calib = calibrationMs();
    const times: number[] = [];
    for (let r = 0; r < 15; r++) {
      const t0 = performance.now();
      const ix = createBacklinkIndex(all);
      times.push(performance.now() - t0);
      expect(ix.size).toBe(COUNT);
    }
    expect(Math.min(...times)).toBeLessThan(RATIO * calib);
  });

  it("updates one note in about 1 ms, scaled to this machine's calibration speed", () => {
    const calib = calibrationMs();
    const ix = createBacklinkIndex(all);
    const times: number[] = [];
    for (let r = 0; r < 200; r++) {
      const s = all[(r * 37) % COUNT]!;
      const t0 = performance.now();
      ix.update({ ...s, title: s.title + "!" });
      ix.backlinks(s.key);
      times.push(performance.now() - t0);
    }
    expect(median(times)).toBeLessThan(UPDATE_RATIO * calib);
    expect(ix.size).toBe(COUNT);
  });

  it("answers the broken and ambiguous links of one note quickly, scaled to this machine", () => {
    const calib = calibrationMs();
    const ix = createBacklinkIndex(all);
    const times: number[] = [];
    for (let r = 0; r < 200; r++) {
      const t0 = performance.now();
      const found = ix.brokenFrom(all[(r * 37) % COUNT]!.key);
      times.push(performance.now() - t0);
      expect(found.length).toBeGreaterThanOrEqual(1); // the link to a title nobody has
    }
    expect(median(times)).toBeLessThan(BROKEN_RATIO * calib);
  });
});
