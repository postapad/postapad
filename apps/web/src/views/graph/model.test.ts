import { describe, expect, it } from "vitest";
import { createBacklinkIndex, ulid, type NoteLink, type Ulid } from "@postapad/core";
import type { NoteEntry } from "../../notes/model";
import { buildGraph, filterEntries, filterOptions, NO_FILTER } from "./model";
import { initLayout, SETTLED, stepLayout } from "./layout";

function entry(id: string, over: Partial<NoteEntry> = {}): NoteEntry {
  return {
    id,
    rev: "r",
    title: "T" + id,
    untitled: false,
    titleKey: "t" + id,
    haystack: null,
    created: 0,
    modified: 0,
    trashedAt: null,
    group: "",
    pinned: false,
    color: "yellow",
    shape: "square",
    archived: false,
    overview: false,
    topics: [],
    topicLabels: [],
    labelCandidates: null,
    hasAttachment: null,
    dates: null,
    readOnly: false,
    ...over,
  };
}

const linkTo = (id: string): NoteLink => ({
  from: 0,
  to: 10,
  target: { kind: "id", id: id as Ulid },
  anchor: null,
  text: null,
  quote: false,
});

/** `n` notes (ids are real ULIDs), each linking to the next `fan` ones; backlinks come from the real index. */
function world(n: number, fan: number, groups = 1) {
  const ids = Array.from({ length: n }, () => ulid());
  const entries = ids.map((id, i) => entry(id, { group: groups > 1 ? `g${i % groups}` : "" }));
  const index = createBacklinkIndex(
    ids.map((id, i) => ({
      key: id,
      id: id,
      title: "",
      trashed: false,
      links: Array.from({ length: fan }, (_, k) => linkTo(ids[(i + k + 1) % n]!)),
    })),
  );
  return { ids, entries, back: (id: string) => index.backlinks(id).map((b) => b.source) };
}

describe("graph model", () => {
  it("makes notes nodes and links edges, once per pair", () => {
    const a = ulid();
    const b = ulid();
    const entries = [entry(a), entry(b)];
    const back = (id: string) => (id === b ? [a] : id === a ? [b] : []);
    const g = buildGraph(entries, NO_FILTER, back);
    expect(g.nodes).toHaveLength(2);
    expect(g.edges).toHaveLength(1);
    expect(g.mode).toBe("all");
    expect(g.nodes.every((n) => n.degree === 1)).toBe(true);
  });

  it("filters by group (with sub-groups), topic (case-insensitive), trash and archive", () => {
    const es = [
      entry("1", { group: "work", topics: ["ideas"] }),
      entry("2", { group: "work/sub" }),
      entry("3", { group: "workshop" }),
      entry("4", { trashedAt: 5 }),
      entry("5", { archived: true }),
    ];
    expect(filterEntries(es, { ...NO_FILTER, group: "work" }).map((e) => e.id)).toEqual(["1", "2"]);
    expect(filterEntries(es, { ...NO_FILTER, topic: "IDEAS" }).map((e) => e.id)).toEqual(["1"]);
    expect(filterEntries(es, NO_FILTER).map((e) => e.id)).toEqual(["1", "2", "3"]);
    expect(filterEntries(es, { ...NO_FILTER, includeArchived: true })).toHaveLength(4);
    const o = filterOptions(es);
    expect(o.groups).toEqual(["work", "work/sub", "workshop"]);
    expect(o.topics).toEqual(["ideas"]);
  });

  it("drops edges to notes outside the filter", () => {
    const es = [entry("a", { group: "x" }), entry("b", { group: "y" })];
    const g = buildGraph(es, { ...NO_FILTER, group: "x" }, () => ["a", "b"]);
    expect(g.nodes).toHaveLength(1);
    expect(g.edges).toHaveLength(0);
  });

  it("clusters by group beyond the cap", () => {
    const { entries, back } = world(60, 2, 6);
    const g = buildGraph(entries, NO_FILTER, back, 20);
    expect(g.mode).toBe("clusters");
    expect(g.nodes).toHaveLength(6);
    expect(g.nodes.every((n) => n.cluster && n.size === 10)).toBe(true);
    expect(g.total).toBe(60);
    expect(g.edges.length).toBeGreaterThan(0);
  });

  it("keeps the best connected notes when one group is too big", () => {
    const { entries, back } = world(60, 1);
    const g = buildGraph(entries, NO_FILTER, back, 20);
    expect(g.mode).toBe("top");
    expect(g.nodes).toHaveLength(20);
  });

  it("10k notes: builds within the cap and settles the layout in slices", () => {
    const { entries, back } = world(10_000, 3, 40);
    const t0 = performance.now();
    const g = buildGraph(entries, NO_FILTER, back);
    const build = performance.now() - t0;
    expect(g.mode).toBe("clusters");
    expect(g.nodes.length).toBeLessThanOrEqual(2000);
    // One group of 2000 notes: the single-note layout at the cap.
    const one = buildGraph(entries, { ...NO_FILTER, group: "g1" }, back);
    expect(one.nodes).toHaveLength(250);
    const big = world(2000, 3);
    const gb = buildGraph(big.entries, NO_FILTER, big.back);
    expect(gb.mode).toBe("all");
    const layout = initLayout(gb);
    const t1 = performance.now();
    stepLayout(gb, layout, 10);
    const perTen = performance.now() - t1;
    console.log(
      `graph perf: 10k build ${build.toFixed(0)} ms; 2000-node layout 10 iterations ${perTen.toFixed(0)} ms`,
    );
    expect(build).toBeLessThan(5000);
    expect(layout.pos.every(Number.isFinite)).toBe(true);
  });
});

describe("layout", () => {
  it("is deterministic, finite and cools down", () => {
    const { entries, back } = world(100, 2);
    const g = buildGraph(entries, NO_FILTER, back);
    const a = initLayout(g);
    const b = initLayout(g);
    stepLayout(g, a, 400);
    stepLayout(g, b, 400);
    expect([...a.pos]).toEqual([...b.pos]);
    expect(a.pos.every(Number.isFinite)).toBe(true);
    expect(a.energy).toBeLessThan(1);
    expect(SETTLED).toBeGreaterThan(0);
  });
  it("handles an empty graph", () => {
    const g = buildGraph([], NO_FILTER, () => []);
    expect(stepLayout(g, initLayout(g), 3)).toBe(0);
  });
});
