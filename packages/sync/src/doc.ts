// The live note document (docs/SYNC.md section 3): one Y.Doc per note per lineage. `body` holds the exact body
// text, `fm` the frontmatter entries per key, `fm0` the prefix the lineage started from, `meta` the lineage and
// `authors` the identities the hub stamped. Pure TypeScript over Yjs: no DOM, Node or Electron APIs.

import * as Y from "yjs";
import {
  countBrokenChars,
  fmForPrefix,
  fmOfPrefix,
  isValidFmRaw,
  materializePrefix,
  materializeText,
  splitPrefix,
} from "./materialize";
import { isSafeUpdate } from "./guard";

/** Root type names. Yjs and yrs address root types by name, so these never change. */
export const ROOT = {
  body: "body",
  fm: "fm",
  fm0: "fm0",
  meta: "meta",
  authors: "authors",
} as const;

const ROOT_NAMES = new Set<string>(Object.values(ROOT));

/** `meta.v`: version of this document model (docs/SYNC.md 3.1). */
export const DOC_MODEL_VERSION = "1";

/**
 * Transaction origins used on one replica. Origins never travel over the wire; they tell local observers (binding,
 * undo manager, hub author tracking) where a change came from.
 */
export const ORIGIN = {
  /** The hub creating a lineage or stamping authors. */
  hub: "hub",
  /** An edit made outside a session and rebased in by the hub (file watcher, git pull, another app). */
  external: "external",
  /** The local user (the only origin the session undo manager tracks). */
  local: "local",
  /** Updates received from the hub or a guest. */
  remote: "remote",
} as const;

/** Lineage identity stored in `meta`. */
export interface LineageInfo {
  readonly noteId: string;
  /** ULID of the lineage. */
  readonly lineage: string;
  /** Positive integer; one more than the previous lineage of the note on this hub. */
  readonly epoch: number;
}

/** Hub-stamped identity of a Yjs client (`authors` value). */
export interface AuthorStamp {
  readonly deviceId: string;
  readonly name: string;
}

/** A new empty replica: GC on, optional fixed client id (tests and fixtures). */
export function newNoteDoc(clientId?: number): Y.Doc {
  const doc = new Y.Doc({ gc: true });
  if (clientId !== undefined) doc.clientID = clientId;
  return doc;
}

export function bodyOf(doc: Y.Doc): Y.Text {
  return doc.getText(ROOT.body);
}

/** The body text of a replica. */
export function bodyString(doc: Y.Doc): string {
  return bodyOf(doc).toJSON();
}

export function fmOf(doc: Y.Doc): Y.Map<string> {
  return doc.getMap<string>(ROOT.fm);
}

/** The prefix the lineage started from (`fm0.prefix`), `""` before the replica has synced. */
export function prefix0Of(doc: Y.Doc): string {
  const v: unknown = doc.getMap(ROOT.fm0).get("prefix");
  return typeof v === "string" ? v : "";
}

/** The current frontmatter key map as a plain map (only string values count). */
export function readFm(doc: Y.Doc): Map<string, string> {
  const out = new Map<string, string>();
  fmOf(doc).forEach((v: unknown, k) => {
    if (typeof v === "string") out.set(k, v);
  });
  return out;
}

/** The lineage stored in `meta`, or `null` when the replica has not received it (or it is malformed). */
export function readLineage(doc: Y.Doc): LineageInfo | null {
  const meta = doc.getMap(ROOT.meta);
  const noteId: unknown = meta.get("noteId");
  const lineage: unknown = meta.get("lineage");
  const epoch: unknown = meta.get("epoch");
  if (typeof noteId !== "string" || typeof lineage !== "string" || typeof epoch !== "string")
    return null;
  if (!/^[1-9][0-9]{0,15}$/.test(epoch)) return null;
  return { noteId, lineage, epoch: Number(epoch) };
}

/**
 * The hub creates a lineage from the stored file in one transaction with its own client id (docs/SYNC.md 3.2).
 * Guests never call this: they start from `newNoteDoc()` and sync from the hub.
 */
export function createLineageDoc(file: string, info: LineageInfo, clientId?: number): Y.Doc {
  if (!Number.isSafeInteger(info.epoch) || info.epoch < 1)
    throw new RangeError("epoch must be a positive integer");
  const doc = newNoteDoc(clientId);
  const { prefix, body } = splitPrefix(file);
  const fm = fmOfPrefix(prefix) ?? new Map<string, string>();
  doc.transact(() => {
    const meta = doc.getMap(ROOT.meta);
    meta.set("v", DOC_MODEL_VERSION);
    meta.set("noteId", info.noteId);
    meta.set("lineage", info.lineage);
    meta.set("epoch", String(info.epoch));
    doc.getMap(ROOT.fm0).set("prefix", prefix);
    const map = fmOf(doc);
    for (const [k, raw] of fm) map.set(k, raw);
    if (body !== "") bodyOf(doc).insert(0, body);
  }, ORIGIN.hub);
  return doc;
}

/** The exact file text of this replica (docs/SYNC.md 4.1). Equal on every replica after sync. */
export function materialize(doc: Y.Doc): string {
  return materializeText(prefix0Of(doc), readFm(doc), bodyString(doc));
}

/** The current prefix (BOM + frontmatter) of this replica. */
export function materializedPrefix(doc: Y.Doc): string {
  return materializePrefix(prefix0Of(doc), readFm(doc));
}

/**
 * Sets the prefix by per-key changes in one transaction (docs/SYNC.md 4.4): a writer computes the new prefix with
 * the core frontmatter edit (for example `updateMetadata` on the materialized text) and passes it here. Returns
 * `false` and changes nothing when the new prefix cannot be expressed per key.
 */
export function setPrefix(doc: Y.Doc, prefix: string, origin: unknown = ORIGIN.local): boolean {
  const next = fmForPrefix(prefix0Of(doc), prefix);
  if (next === null) return false;
  applyFm(doc, next, origin);
  return true;
}

/** Makes `fm` equal to `next`, touching only keys whose raw value differs. */
export function applyFm(doc: Y.Doc, next: ReadonlyMap<string, string>, origin: unknown): void {
  const map = fmOf(doc);
  const current = readFm(doc);
  const removed = [...map.keys()].filter((k) => !next.has(k));
  const changed = [...next].filter(([k, raw]) => current.get(k) !== raw);
  if (removed.length === 0 && changed.length === 0) return;
  doc.transact(() => {
    for (const k of removed) map.delete(k);
    for (const [k, raw] of changed) map.set(k, raw);
  }, origin);
}

/**
 * Records the identity of a client the first time the hub applies one of its updates (docs/SYNC.md 3.1). Hub only;
 * an existing stamp is never replaced. Returns whether a stamp was written.
 */
export function stampAuthor(doc: Y.Doc, clientId: number, author: AuthorStamp): boolean {
  const authors = doc.getMap(ROOT.authors);
  const key = String(clientId);
  if (authors.has(key)) return false;
  doc.transact(
    () => authors.set(key, { deviceId: author.deviceId, name: author.name }),
    ORIGIN.hub,
  );
  return true;
}

/** Hub-stamped identities by Yjs client id. */
export function readAuthors(doc: Y.Doc): Map<number, AuthorStamp> {
  const out = new Map<number, AuthorStamp>();
  doc.getMap(ROOT.authors).forEach((v: unknown, k) => {
    if (typeof v !== "object" || v === null) return;
    const { deviceId, name } = v as Record<string, unknown>;
    if (typeof deviceId === "string" && typeof name === "string")
      out.set(Number(k), { deviceId, name });
  });
  return out;
}

/** Why the hub refuses a guest update (docs/SYNC.md 5.4). */
export type UpdateRefusal =
  /** The bytes do not decode as a Yjs v1 update. */
  | "malformed"
  /** The update depends on changes the hub does not have; the guest must resync. */
  | "incomplete"
  /** The update touches `fm0`, `meta`, `authors` or another root type. */
  | "hub-only"
  /** The body would hold formatting, embeds or non-text content. */
  | "invalid-content"
  /** The update splits a UTF-16 surrogate pair or a CRLF line break. */
  | "split-character"
  /** A frontmatter value is not one well-formed entry for its key, or the prefix would not read back per key. */
  | "invalid-frontmatter";

export type UpdateCheck =
  { readonly ok: true } | { readonly ok: false; readonly reason: UpdateRefusal };

function sameMap(a: ReadonlyMap<string, string> | null, b: ReadonlyMap<string, string>): boolean {
  if (a?.size !== b.size) return false;
  for (const [k, v] of b) if (a.get(k) !== v) return false;
  return true;
}

const refuse = (reason: UpdateRefusal): UpdateCheck => ({ ok: false, reason });

type UpdateStructs = ReturnType<typeof Y.decodeUpdate>["structs"];
type UpdateDeletes = ReturnType<typeof Y.decodeUpdate>["ds"];

/** Number of U+FFFD in the strings an update inserts. */
function insertedReplacementChars(structs: UpdateStructs): number {
  let n = 0;
  for (const s of structs) {
    if (s instanceof Y.Item && s.content instanceof Y.ContentString) {
      for (const ch of s.content.str) if (ch === "�") n++;
    }
  }
  return n;
}

/** A body unit an item of the update names as its neighbour: in the update itself or live in the hub's body. */
type NamedUnit =
  | { readonly at: "hub"; readonly index: number; readonly code: number }
  | { readonly at: "own"; readonly struct: Y.Item; readonly offset: number; readonly code: number };

/** The structs of an update by client, each list in clock order, so an id resolves by binary search. */
type StructIndex = ReadonlyMap<number, UpdateStructs>;

function indexStructs(structs: UpdateStructs): StructIndex {
  const out = new Map<number, UpdateStructs>();
  for (const s of structs) {
    const list = out.get(s.id.client);
    if (list) list.push(s);
    else out.set(s.id.client, [s]);
  }
  for (const list of out.values()) list.sort((a, b) => a.id.clock - b.id.clock);
  return out;
}

/** The struct of the update that holds `id`, or null. */
function structOf(index: StructIndex, id: Y.ID): UpdateStructs[number] | null {
  const list = index.get(id.client);
  if (!list) return null;
  let lo = 0;
  let hi = list.length;
  // The last struct that starts at or before the clock.
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid]!.id.clock <= id.clock) lo = mid + 1;
    else hi = mid;
  }
  const s = list[lo - 1];
  return s !== undefined && id.clock < s.id.clock + s.length ? s : null;
}

/**
 * The distinct ids the update names that are not structs of the update itself (origins, right origins and the ends
 * of deleted ranges), counted per client. The hub resolves each in its document by a binary search (`HubLookup`),
 * and Yjs may split the struct an id falls in, which costs a copy of that client's struct list; so the hub budgets
 * these counts against the struct counts of the clients they name. Linear in the update (a binary search per id).
 * Twin of the Rust `hub_refs`.
 */
export function hubRefs(structs: UpdateStructs, update: UpdateDeletes): Map<number, number> {
  const index = indexStructs(structs);
  const seen = new Set<string>();
  const out = new Map<number, number>();
  const note = (id: Y.ID): void => {
    if (structOf(index, id) !== null) return;
    const key = `${id.client}:${id.clock}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.set(id.client, (out.get(id.client) ?? 0) + 1);
  };
  for (const s of structs) {
    if (!(s instanceof Y.Item)) continue;
    if (s.origin !== null) note(s.origin);
    if (s.rightOrigin !== null) note(s.rightOrigin);
  }
  for (const [client, items] of update.clients) {
    for (const d of items) {
      if (d.len === 0) continue;
      note(Y.createID(client, d.clock));
      note(Y.createID(client, d.clock + d.len - 1));
    }
  }
  return out;
}

/** The number of distinct ids the update names outside itself (`hubRefs`, all clients). */
export function hubRefCount(structs: UpdateStructs, update: UpdateDeletes): number {
  let n = 0;
  for (const c of hubRefs(structs, update).values()) n += c;
  return n;
}

/** Content refs whose adjacent items Yjs and yrs merge into one (deleted, JSON, string, `Any`). */
const MERGEABLE_REFS = new Set([1, 2, 4, 8]);

const sameId = (a: Y.ID | null, b: Y.ID | null): boolean =>
  a === null || b === null ? a === b : a.client === b.client && a.clock === b.clock;

/**
 * The struct counts of `clients` in `doc` (the hub's ref work budget), by one rule that does not depend on how a
 * CRDT library happened to split and merge its blocks (docs/SYNC.md 5.4). Yjs and yrs agree on every unit of a
 * document (its origin, right origin and kind) but not always on where block boundaries fall, so the rule counts the
 * runs of units that a fully merged layout would hold: a unit continues the run of the unit before it (same client,
 * previous clock) when both are GC, or both are items of the same mergeable content (deleted, JSON, string, `Any`)
 * and the unit's origin is that unit, its right origin is the same, and no other item names that unit as its
 * origin. Read from the structs as they are encoded, so it equals the Rust `struct_counts` of the encoded state.
 * Linear in the number of structs.
 */
export function structCounts(doc: Y.Doc, clients: Iterable<number>): Map<number, number> {
  const store = doc.store;
  const wanted = new Set(clients);
  // Every unit of a wanted client some item names as its origin, with how many items name it.
  const named = new Map<number, Map<number, number>>();
  for (const structs of store.clients.values()) {
    for (const s of structs) {
      if (!(s instanceof Y.Item) || s.origin === null || !wanted.has(s.origin.client)) continue;
      let m = named.get(s.origin.client);
      if (m === undefined) named.set(s.origin.client, (m = new Map<number, number>()));
      m.set(s.origin.clock, (m.get(s.origin.clock) ?? 0) + 1);
    }
  }
  const out = new Map<number, number>();
  for (const client of wanted) {
    const structs = store.clients.get(client);
    if (structs === undefined) continue;
    const m = named.get(client) ?? new Map<number, number>();
    const clocks = [...m.keys()].sort((a, b) => a - b);
    // The number of named clocks below `clock`.
    const below = (clock: number): number => {
      let lo = 0;
      let hi = clocks.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (clocks[mid]! < clock) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    let runs = 0;
    let prev: Y.Item | Y.GC | null = null;
    for (const s of structs) {
      if (!(s instanceof Y.Item) && !(s instanceof Y.GC)) continue;
      let continues = false;
      if (prev !== null && prev.id.clock + prev.length === s.id.clock) {
        if (prev instanceof Y.GC && s instanceof Y.GC) continues = true;
        else if (prev instanceof Y.Item && s instanceof Y.Item) {
          const at = s.id.clock - 1;
          const ref = prev.content.getRef();
          continues =
            ref === s.content.getRef() &&
            MERGEABLE_REFS.has(ref) &&
            sameId(s.origin, Y.createID(client, at)) &&
            sameId(s.rightOrigin, prev.rightOrigin) &&
            m.get(at) === 1;
        }
      }
      if (!continues) runs += 1;
      // A unit inside the struct that another item names as its origin ends a run.
      if (s instanceof Y.Item)
        runs += below(s.id.clock + Math.max(s.length - 1, 0)) - below(s.id.clock);
      prev = s;
    }
    out.set(client, runs);
  }
  return out;
}

/**
 * Resolves ids in the hub's body. The body is walked once, on the first lookup, to find where each live item starts;
 * after that an id costs a binary search over its client's structs. Answers are memoized by `client:clock`.
 */
class HubLookup {
  private starts: Map<Y.AbstractStruct, number> | null = null;
  private body: string | null = null;
  private readonly memo = new Map<string, NamedUnit | null>();

  constructor(private readonly doc: Y.Doc) {}

  unitAt(id: Y.ID): NamedUnit | null {
    const key = `${id.client}:${id.clock}`;
    const known = this.memo.get(key);
    if (known !== undefined) return known;
    const found = this.find(id);
    this.memo.set(key, found);
    return found;
  }

  /**
   * The live body unit `id` names, or null when it is unknown, deleted, not countable or not in the body: what a
   * relative position at `id` resolves to when the positions before and after it differ by one.
   */
  private find(id: Y.ID): NamedUnit | null {
    const store = this.doc.store;
    const structs = store.clients.get(id.client);
    if (structs === undefined || Y.getState(store, id.client) <= id.clock) return null;
    const s = structs[Y.findIndexSS(structs, id.clock)];
    if (s === undefined) return null;
    if (this.starts === null) this.index();
    const start = this.starts!.get(s);
    if (start === undefined) return null;
    const index = start + id.clock - s.id.clock;
    const body = this.body!;
    if (index >= body.length) return null;
    return { at: "hub", index, code: body.charCodeAt(index) };
  }

  /** One walk over the body: the start index of every live, countable item. */
  private index(): void {
    const starts = new Map<Y.AbstractStruct, number>();
    let at = 0;
    for (let n = bodyOf(this.doc)._start; n !== null; n = n.right) {
      if (n.deleted || !n.countable) continue;
      starts.set(n, at);
      at += n.length;
    }
    this.starts = starts;
    this.body = bodyString(this.doc);
  }
}

function unitAt(index: StructIndex, hub: HubLookup, id: Y.ID): NamedUnit | null {
  const s = structOf(index, id);
  if (s !== null) {
    if (!(s instanceof Y.Item) || !(s.content instanceof Y.ContentString)) return null;
    const offset = id.clock - s.id.clock;
    return { at: "own", struct: s, offset, code: s.content.str.charCodeAt(offset) };
  }
  return hub.unitAt(id);
}

function adjacent(a: NamedUnit, b: NamedUnit): boolean {
  if (a.at === "hub" && b.at === "hub") return b.index === a.index + 1;
  if (a.at === "own" && b.at === "own") return a.struct === b.struct && b.offset === a.offset + 1;
  return false;
}

const isHigh = (u: NamedUnit | null): boolean => u !== null && u.code >= 0xd800 && u.code <= 0xdbff;
const isLow = (u: NamedUnit | null): boolean => u !== null && u.code >= 0xdc00 && u.code <= 0xdfff;

/**
 * Whether the update names a position inside a surrogate pair or between the CR and LF of a line break explicitly
 * (docs/SYNC.md 5.4): an item whose origin is a high surrogate or whose right origin is a low surrogate, an item
 * whose origin is a CR and whose right origin is the LF right after it, or a deletion that starts on a low or ends
 * on a high surrogate. Inserts that land between a CR and an LF only through concurrent edits name no such pair.
 */
function explicitSplit(doc: Y.Doc, update: UpdateDeletes, structs: UpdateStructs): boolean {
  const index = indexStructs(structs);
  const hub = new HubLookup(doc);
  for (const s of structs) {
    if (!(s instanceof Y.Item)) continue;
    const left = s.origin === null ? null : unitAt(index, hub, s.origin);
    const right = s.rightOrigin === null ? null : unitAt(index, hub, s.rightOrigin);
    if (isHigh(left) || isLow(right)) return true;
    if (left?.code === 13 && right?.code === 10 && adjacent(left, right)) return true;
  }
  for (const [client, items] of update.clients) {
    for (const d of items) {
      if (d.len === 0) continue;
      if (isLow(unitAt(index, hub, Y.createID(client, d.clock)))) return true;
      const last = Y.createID(client, d.clock + d.len - 1);
      if (isHigh(unitAt(index, hub, last))) return true;
    }
  }
  return false;
}

function hubOnlyState(doc: Y.Doc): string {
  return JSON.stringify([
    doc.getMap(ROOT.fm0).toJSON(),
    doc.getMap(ROOT.meta).toJSON(),
    doc.getMap(ROOT.authors).toJSON(),
  ]);
}

/**
 * Checks a guest update before the hub applies it (docs/SYNC.md 5.4). It is applied to a probe copy, never to

 * `doc`. Cost is linear in the document size plus the (capped) number of structs in the update.
 */
export function checkGuestUpdate(doc: Y.Doc, update: Uint8Array): UpdateCheck {
  let structs: UpdateStructs;
  let ds: UpdateDeletes;
  // Bounded and well-formed before Yjs reads any of it (the twin of the Rust scan).
  if (!isSafeUpdate(update)) return refuse("malformed");
  try {
    ({ structs, ds } = Y.decodeUpdate(update));
  } catch {
    return refuse("malformed");
  }
  const inserted = insertedReplacementChars(structs);
  const probe = newNoteDoc();
  try {
    Y.applyUpdate(probe, Y.encodeStateAsUpdate(doc));
    // Materialize the known root types before the update so the probe types match the hub's.
    for (const name of [ROOT.fm0, ROOT.meta, ROOT.authors, ROOT.fm]) probe.getMap(name);
    bodyOf(probe);
    const hubOnlyBefore = hubOnlyState(probe);
    try {
      Y.applyUpdate(probe, update);
    } catch {
      return refuse("malformed");
    }
    if (probe.store.pendingStructs !== null || probe.store.pendingDs !== null)
      return refuse("incomplete");
    for (const name of probe.share.keys()) if (!ROOT_NAMES.has(name)) return refuse("hub-only");
    if (hubOnlyState(probe) !== hubOnlyBefore) return refuse("hub-only");

    const delta = bodyOf(probe).toDelta() as readonly { insert?: unknown; attributes?: unknown }[];
    // Other countable content (`Any`, binary) takes positions in the text but appears in neither its string nor
    // its delta.
    if (
      bodyOf(probe).length !== bodyString(probe).length ||
      delta.some((op) => typeof op.insert !== "string" || op.attributes !== undefined)
    ) {
      return refuse("invalid-content");
    }
    const before = countBrokenChars(bodyString(doc));
    const after = countBrokenChars(bodyString(probe));
    if (
      after.lone > before.lone ||
      after.replacement > before.replacement + inserted ||
      explicitSplit(doc, ds, structs)
    ) {
      return refuse("split-character");
    }

    const fmBefore = readFm(doc);
    let fmChanged = fmOf(probe).size !== fmOf(doc).size;
    for (const [k, v] of fmOf(probe).entries() as IterableIterator<[string, unknown]>) {
      if (typeof v !== "string") return refuse("invalid-frontmatter");
      if (fmBefore.get(k) === v) continue;
      fmChanged = true;
      if (!isValidFmRaw(k, v)) return refuse("invalid-frontmatter");
    }
    if (fmChanged) {
      const prefix0 = prefix0Of(probe);
      if (fmOfPrefix(prefix0) === null) return refuse("invalid-frontmatter");
      const fm = readFm(probe);
      const back = fmForPrefix(prefix0, materializePrefix(prefix0, fm));
      if (!sameMap(back, fm)) return refuse("invalid-frontmatter");
    }
    return { ok: true };
  } finally {
    probe.destroy();
  }
}
