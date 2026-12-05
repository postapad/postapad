// Pure, DOM-free model of the note network view: which notes are nodes, which links are edges, how the
// graph is filtered by group and topic, and how it is capped. Beyond MAX_NODES visible nodes the graph
// shows one node per group (a cluster) instead, or the best-connected notes when one group is too big.
import { topicKey } from "@postapad/core";
import type { NoteEntry } from "../../notes/model";

/** Most single notes drawn at once. */
export const MAX_NODES = 2000;

export interface GraphNode {
  /** Note id, or `group:<path>` for a cluster. */
  id: string;
  /** Note title, or the group path of a cluster (`""` = notes without a group). */
  label: string;
  untitled: boolean;
  /** Notes inside a cluster; 1 for a note. */
  size: number;
  cluster: boolean;
  /** The group of the note, or the group path of the cluster. */
  group: string;
  /** Edges touching this node. */
  degree: number;
}

export interface GraphEdge {
  from: number;
  to: number;
  /** Links between the two ends (more than 1 only for clusters). */
  weight: number;
}

export interface GraphFilter {
  /** Only notes in this group or below it (`""` = every group). */
  group: string;
  /** Only notes with this topic (`""` = every topic). */
  topic: string;
  includeArchived: boolean;
}

export interface GraphModel {
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** Notes that passed the filter. */
  total: number;
  /** "all": every note is a node; "clusters": one node per group; "top": the best connected notes. */
  mode: "all" | "clusters" | "top";
}

export const NO_FILTER: GraphFilter = { group: "", topic: "", includeArchived: false };

/** Notes outside the trash that pass the filter. */
export function filterEntries(entries: readonly NoteEntry[], f: GraphFilter): NoteEntry[] {
  const tk = f.topic === "" ? "" : topicKey(f.topic);
  return entries.filter((e) => {
    if (e.trashedAt !== null) return false;
    if (e.archived && !f.includeArchived) return false;
    if (f.group !== "" && e.group !== f.group && !e.group.startsWith(f.group + "/")) return false;
    if (tk !== "" && !e.topics.some((t) => topicKey(t) === tk)) return false;
    return true;
  });
}

/** Distinct groups (every ancestor too) and topics (first spelling of each), sorted, for the filters. */
export function filterOptions(entries: readonly NoteEntry[]): {
  groups: string[];
  topics: string[];
} {
  const groups = new Set<string>();
  const topics = new Map<string, string>();
  for (const e of entries) {
    if (e.trashedAt !== null) continue;
    if (e.group !== "") {
      const parts = e.group.split("/");
      for (let i = 1; i <= parts.length; i++) groups.add(parts.slice(0, i).join("/"));
    }
    for (const t of e.topics) {
      const k = topicKey(t);
      if (k !== "" && !topics.has(k)) topics.set(k, t);
    }
  }
  const cmp = (a: string, b: string) => a.localeCompare(b);
  return { groups: [...groups].sort(cmp), topics: [...topics.values()].sort(cmp) };
}

/**
 * Builds the graph of `entries` (already read from the store). `backlinks(id)` gives the ids of the notes
 * linking to `id` (the app's backlink index). Links to or from notes outside the filter are dropped.
 */
export function buildGraph(
  entries: readonly NoteEntry[],
  filter: GraphFilter,
  backlinks: (id: string) => readonly string[],
  maxNodes: number = MAX_NODES,
): GraphModel {
  const kept = filterEntries(entries, filter);
  const idSet = new Set(kept.map((e) => e.id));
  // Directed pairs "source -> target" between kept notes, each pair once.
  const pairs: Array<[string, string]> = [];
  const degree = new Map<string, number>();
  for (const e of kept) {
    const seen = new Set<string>();
    for (const src of backlinks(e.id)) {
      if (src === e.id || !idSet.has(src) || seen.has(src)) continue;
      seen.add(src);
      pairs.push([src, e.id]);
      degree.set(src, (degree.get(src) ?? 0) + 1);
      degree.set(e.id, (degree.get(e.id) ?? 0) + 1);
    }
  }
  const noteNode = (e: NoteEntry): GraphNode => ({
    id: e.id,
    label: e.title,
    untitled: e.untitled,
    size: 1,
    cluster: false,
    group: e.group,
    degree: 0,
  });

  if (kept.length <= maxNodes) return finish(kept.map(noteNode), pairs, kept.length, "all");

  const byGroup = new Map<string, NoteEntry[]>();
  for (const e of kept) {
    const list = byGroup.get(e.group);
    if (list) list.push(e);
    else byGroup.set(e.group, [e]);
  }
  if (
    byGroup.size > 1 &&
    byGroup.size <= maxNodes &&
    [...byGroup.values()].every((l) => l.length <= maxNodes)
  ) {
    // One node per group; the links between groups are summed on one edge each.
    const groupOf = new Map<string, string>();
    for (const e of kept) groupOf.set(e.id, e.group);
    const nodes: GraphNode[] = [...byGroup.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([g, list]) => ({
        id: "group:" + g,
        label: g,
        untitled: false,
        size: list.length,
        cluster: true,
        group: g,
        degree: 0,
      }));
    const at = new Map(nodes.map((n, i) => [n.group, i]));
    const sums = new Map<string, GraphEdge>();
    for (const [s, t] of pairs) {
      const a = at.get(groupOf.get(s)!)!;
      const b = at.get(groupOf.get(t)!)!;
      if (a === b) continue;
      const key = a < b ? `${a}:${b}` : `${b}:${a}`;
      const cur = sums.get(key);
      if (cur) cur.weight++;
      else sums.set(key, { from: Math.min(a, b), to: Math.max(a, b), weight: 1 });
    }
    return finishEdges(nodes, [...sums.values()], kept.length, "clusters");
  }

  // One big group (or too many groups): keep the best connected notes, then the newest.
  const top = [...kept]
    .sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) || b.modified - a.modified)
    .slice(0, maxNodes);
  const topIds = new Set(top.map((e) => e.id));
  return finish(
    top.map(noteNode),
    pairs.filter(([s, t]) => topIds.has(s) && topIds.has(t)),
    kept.length,
    "top",
  );
}

function finish(
  nodes: GraphNode[],
  pairs: Array<[string, string]>,
  total: number,
  mode: GraphModel["mode"],
): GraphModel {
  const at = new Map(nodes.map((n, i) => [n.id, i]));
  const edges: GraphEdge[] = [];
  const seen = new Set<string>();
  for (const [s, t] of pairs) {
    const a = at.get(s);
    const b = at.get(t);
    if (a === undefined || b === undefined) continue;
    // A pair linked both ways is one line.
    const key = a < b ? `${a}:${b}` : `${b}:${a}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ from: a, to: b, weight: 1 });
  }
  return finishEdges(nodes, edges, total, mode);
}

function finishEdges(
  nodes: GraphNode[],
  edges: GraphEdge[],
  total: number,
  mode: GraphModel["mode"],
): GraphModel {
  for (const e of edges) {
    nodes[e.from]!.degree++;
    nodes[e.to]!.degree++;
  }
  return { nodes, edges, total, mode };
}
