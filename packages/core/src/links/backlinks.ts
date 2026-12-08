// The backlink index (docs/FORMAT.md §6.3.4-6.3.5). Derived from note text in memory like the topic
// index: never stored, never writes, can be rebuilt at any time. Pure TypeScript.

import { topicKey as fullTopicKey } from "../format/parse";
import type {
  Backlink,
  BacklinkIndex,
  CreateBacklinkIndex,
  LinkSource,
  LinkState,
  NoteLink,
  NoteLinkTarget,
  OutgoingProblem,
  Resolution,
} from "./types";

/** Printable ASCII without leading or trailing space: normalization and trimming cannot change it. */
const PLAIN_ASCII = /^[!-~](?:[ -~]*[!-~])?$/;
/** Title comparison key (FORMAT.md §3.3): same as `topicKey`, with a fast path for plain ASCII. */
const topicKey = (s: string): string => (PLAIN_ASCII.test(s) ? s.toLowerCase() : fullTopicKey(s));

const byUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const bySourceThenOffset = (a: Backlink, b: Backlink): number =>
  byUnits(a.source, b.source) || a.link.from - b.link.from;

/** A key set that costs nothing for the usual single member. */
type Keys = string | string[];

/**
 * One way of naming a note: by id or by normalized title. `holders` maps a name to the notes that
 * have it; `incoming` maps a name to the links (of notes outside the trash) aimed at it.
 */
interface Space {
  readonly holders: Map<string, Keys>;
  readonly incoming: Map<string, Backlink[]>;
}

const newSpace = (): Space => ({ holders: new Map(), incoming: new Map() });

function addHolder(map: Map<string, Keys>, name: string, key: string): void {
  const cur = map.get(name);
  if (cur === undefined) map.set(name, key);
  else if (typeof cur === "string") map.set(name, [cur, key]);
  else cur.push(key);
}

function dropHolder(map: Map<string, Keys>, name: string, key: string): void {
  const cur = map.get(name);
  if (cur === undefined) return;
  if (typeof cur === "string") {
    if (cur === key) map.delete(name);
    return;
  }
  const rest = cur.filter((k) => k !== key);
  if (rest.length === 0) map.delete(name);
  else map.set(name, rest.length === 1 ? rest[0]! : rest);
}

interface Stored {
  readonly source: LinkSource;
  /** Upper-case id, or null when unadopted. */
  readonly idName: string | null;
  readonly titleName: string;
  /** Names this note's links were added under in `incoming` (empty when it is in the trash). */
  readonly idTargets: readonly string[];
  readonly titleTargets: readonly string[];
}

/**
 * Builds a backlink index. `update` costs the note's old and new links; `resolve` and `backlinks`
 * cost the matching notes and the links aimed at them, never the vault size.
 */
export const createBacklinkIndex: CreateBacklinkIndex = (sources) => {
  const notes = new Map<string, Stored>();
  const ids = newSpace();
  const titles = newSpace();

  function dropIncoming(space: Space, names: readonly string[], key: string): void {
    for (const name of names) {
      const list = space.incoming.get(name);
      if (!list) continue;
      const rest = list.filter((b) => b.source !== key);
      if (rest.length === 0) space.incoming.delete(name);
      else space.incoming.set(name, rest);
    }
  }

  function detach(key: string): void {
    const old = notes.get(key);
    if (!old) return;
    notes.delete(key);
    if (old.idName !== null) dropHolder(ids.holders, old.idName, key);
    dropHolder(titles.holders, old.titleName, key);
    dropIncoming(ids, old.idTargets, key);
    dropIncoming(titles, old.titleTargets, key);
  }

  function resolveIn(space: Space, name: string): Resolution {
    const found = space.holders.get(name);
    if (found === undefined) return { state: "missing", keys: [] };
    const live: string[] = [];
    const trashed: string[] = [];
    for (const k of typeof found === "string" ? [found] : found)
      (notes.get(k)!.source.trashed ? trashed : live).push(k);
    if (live.length > 0) {
      live.sort(byUnits);
      return { state: live.length === 1 ? "ok" : "ambiguous", keys: live };
    }
    trashed.sort(byUnits);
    return { state: "trashed", keys: trashed };
  }

  const index: BacklinkIndex = {
    update(source) {
      detach(source.key);
      const idName = source.id === null ? null : source.id.toUpperCase();
      const idTargets: string[] = [];
      const titleTargets: string[] = [];
      if (!source.trashed) {
        const add = (link: NoteLink, embed: boolean): void => {
          const t = link.target;
          const space = t.kind === "id" ? ids : titles;
          const name = t.kind === "id" ? t.id.toUpperCase() : topicKey(t.title);
          (t.kind === "id" ? idTargets : titleTargets).push(name);
          const entry = { source: source.key, link, embed };
          const list = space.incoming.get(name);
          if (list) list.push(entry);
          else space.incoming.set(name, [entry]);
        };
        for (const link of source.links) add(link, false);
        // A note embed counts like an id link (FORMAT.md §6.6).
        for (const e of source.embeds ?? []) {
          add(
            {
              from: e.from,
              to: e.to,
              target: { kind: "id", id: e.id },
              anchor: e.anchor,
              text: e.text,
              quote: false,
            },
            true,
          );
        }
      }
      const titleName = topicKey(source.title);
      notes.set(source.key, { source, idName, titleName, idTargets, titleTargets });
      if (idName !== null) addHolder(ids.holders, idName, source.key);
      addHolder(titles.holders, titleName, source.key);
    },
    remove(key) {
      detach(key);
    },
    resolve(target: NoteLinkTarget) {
      return target.kind === "id"
        ? resolveIn(ids, target.id.toUpperCase())
        : resolveIn(titles, topicKey(target.title));
    },
    backlinks(key) {
      const me = notes.get(key);
      if (!me) return [];
      const out: Backlink[] = [];
      const own: [Space, string | null][] = [
        [ids, me.idName],
        [titles, me.titleName === "" ? null : me.titleName],
      ];
      for (const [space, name] of own) {
        if (name === null) continue;
        const list = space.incoming.get(name);
        if (!list) continue;
        const r = resolveIn(space, name);
        if (r.state !== "ok" || r.keys[0] !== key) continue;
        for (const b of list) if (b.source !== key) out.push(b);
      }
      return out.sort(bySourceThenOffset);
    },
    broken(includeEmbeds = false) {
      const out: (Backlink & { state: Exclude<LinkState, "ok"> })[] = [];
      for (const space of [ids, titles]) {
        for (const [name, list] of space.incoming) {
          const { state } = resolveIn(space, name);
          if (state === "ok") continue;
          // A note embed is a backlink and a graph edge, not a broken link to report.
          for (const b of list) if (includeEmbeds || !b.embed) out.push({ ...b, state });
        }
      }
      return out.sort(bySourceThenOffset);
    },
    brokenFrom(key, includeEmbeds = false) {
      const me = notes.get(key);
      if (!me || me.source.trashed) return [];
      const out: OutgoingProblem[] = [];
      const check = (link: NoteLink): void => {
        const t = link.target;
        const r =
          t.kind === "id"
            ? resolveIn(ids, t.id.toUpperCase())
            : resolveIn(titles, topicKey(t.title));
        if (r.state !== "ok") out.push({ link, state: r.state, keys: r.keys });
      };
      for (const link of me.source.links) check(link);
      if (includeEmbeds) {
        for (const e of me.source.embeds ?? []) {
          check({
            from: e.from,
            to: e.to,
            target: { kind: "id", id: e.id },
            anchor: e.anchor,
            text: e.text,
            quote: false,
          });
        }
      }
      return out.sort((a, b) => a.link.from - b.link.from);
    },
    get size() {
      return notes.size;
    },
  };
  if (sources) for (const s of sources) index.update(s);
  return index;
};
