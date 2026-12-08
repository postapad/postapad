// Lineages (docs/SYNC.md section 7): which CRDT history a replica belongs to, when a hub starts a new one, and
// the offline fallback when a guest's lineage is gone (CRDT merge → line diff3 → Conflict copy). Pure TypeScript.

import * as Y from "yjs";
import { diff3Merge, parseNote } from "@postapad/core";
import { ORIGIN, type LineageInfo } from "./doc";
import { rebase } from "./rebase";

/** How a replica that wants to join relates to the hub's current lineage (docs/SYNC.md 7.2). */
export type JoinDecision =
  /** No local state for this note: start from an empty doc and sync. */
  | "fresh"
  /** Same lineage: exchange state vectors, the CRDT merges. */
  | "same"
  /** Different lineage: drop the local doc after the fallback merge (`fallbackMerge`). */
  | "changed";

/** Lineages compare by id only; the epoch is informative. A different note id is a caller bug. */
export function compareLineage(local: LineageInfo | null, hub: LineageInfo): JoinDecision {
  if (local === null) return "fresh";
  if (local.noteId !== hub.noteId) throw new Error("lineages of different notes");
  return local.lineage === hub.lineage ? "same" : "changed";
}

/** Epoch of the next lineage of a note: one more than the last one the hub knows, else 1. */
export function nextEpoch(previous: number | null): number {
  return previous === null ? 1 : previous + 1;
}

/** Compaction thresholds (docs/SYNC.md 7.3). */
export const COMPACT_RATIO = 4;
export const COMPACT_MIN_BYTES = 256 * 1024;

/** UTF-8 length of a JS string (lone surrogates count as U+FFFD, 3 bytes). */
export function utf8Length(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i++;
      } else n += 3;
    } else n += 3;
  }
  return n;
}

/**
 * Whether an idle doc (no open session) should be replaced by a new lineage: its encoded state is larger than
 * `COMPACT_RATIO` times the materialized file and larger than `COMPACT_MIN_BYTES`. Checked at session end only.
 */
export function shouldCompact(encodedStateBytes: number, materializedText: string): boolean {
  return (
    encodedStateBytes > COMPACT_MIN_BYTES &&
    encodedStateBytes > COMPACT_RATIO * utf8Length(materializedText)
  );
}

/** File name of a persisted doc (docs/SYNC.md 9): `<noteId>.<lineage>.bin`. */
export function ydocFileName(noteId: string, lineage: string): string {
  if (!/^[0-9A-Za-z]+$/.test(noteId) || !/^[0-9A-Za-z]+$/.test(lineage)) {
    throw new Error("note and lineage ids must be alphanumeric");
  }
  return `${noteId}.${lineage}.bin`;
}

/**
 * Whether a replica with state vector `local` has nothing the hub (state vector `hub`) lacks. A guest that is
 * caught up after a sync round refreshes its fallback base (docs/SYNC.md 7.4).
 */
export function isCaughtUp(local: Uint8Array, hub: Uint8Array): boolean {
  const h = Y.decodeStateVector(hub);
  for (const [client, clock] of Y.decodeStateVector(local)) {
    if (clock > (h.get(client) ?? 0)) return false;
  }
  return true;
}

/** Persisted guest state for one note (docs/SYNC.md 9). */
export interface GuestRecord extends LineageInfo {
  /** Hub the doc belongs to (host vault id or server vault id). */
  readonly hub: string;
  /** `Y.encodeStateAsUpdate` of the guest doc. */
  readonly update: Uint8Array;
  /** Materialized text at the last point the guest was caught up with the hub (the fallback base). */
  readonly base: string;
}

/** Result of the offline fallback merge (docs/SYNC.md 8). */
export type FallbackResult =
  /** The guest changed nothing since `base`: take the hub's text. */
  | { readonly kind: "unchanged" }
  | { readonly kind: "clean"; readonly text: string }
  /** Keep the guest's text as a `Conflict:` copy; the note shows the hub's text. */
  | { readonly kind: "conflict"; readonly reason: "overlap" | "frontmatter" };

/** Line diff3 of the guest's text against the hub's, from the guest's last caught-up text. */
export function fallbackMerge(input: {
  base: string;
  local: string;
  remote: string;
}): FallbackResult {
  const { base, local, remote } = input;
  if (local === base || local === remote) return { kind: "unchanged" };
  const merged = diff3Merge({ base, local, remote });
  if (merged === null) return { kind: "conflict", reason: "overlap" };
  const want = parseNote(remote).id;
  if (want !== null && parseNote(merged).id !== want)
    return { kind: "conflict", reason: "frontmatter" };
  return { kind: "clean", text: merged };
}

/**
 * Applies a clean fallback result to the guest's doc on the hub's new lineage as one local transaction. Returns
 * `false` (nothing changed; treat as a conflict) when the text cannot be expressed on that lineage.
 */
export function adoptFallback(doc: Y.Doc, text: string): boolean {
  return rebase(doc, text, ORIGIN.local).kind !== "new-lineage";
}
