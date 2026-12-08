// Unfinished incoming transfers: chunks of a bundle that has not fully arrived, kept in `postapad-transfers` so the
// transfer can resume. They count against this origin's storage quota, so they are listed for the user to discard and
// expire on their own after a bounded age. Removing one never touches a received bundle (a verified record) or any
// note: the sender can simply send it again.
import type { TransferRecord, TransferStore } from "@postapad/protocol";
import type { PairRecord } from "../devices-store";

/** An unfinished transfer nobody has continued for this long is removed (7 days). */
export const PARTIAL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Room left free in storage when deciding whether an offer fits (notes need space too). */
export const STORAGE_HEADROOM_BYTES = 32 * 1024 * 1024;

export interface PartialItem {
  readonly tid: string;
  readonly name: string;
  readonly size: number;
  /** Bytes stored so far. */
  readonly received: number;
  readonly from: string;
  readonly startedAt: number;
}

/** The unfinished transfers, oldest first. `exclude` leaves out the ones running right now. */
export async function listPartials(
  store: TransferStore,
  pairs: readonly PairRecord[],
  fingerprint: (noisePublic: Uint8Array) => string,
  exclude: ReadonlySet<string> = new Set(),
): Promise<PartialItem[]> {
  const names = new Map(pairs.map((p) => [fingerprint(p.noisePublic), p.name]));
  const records = (await store.list()).filter(
    (r) => r.state === "receiving" && !exclude.has(r.tid),
  );
  const out: PartialItem[] = [];
  for (const r of records) {
    const have = await store.chunkIndexes(r.tid);
    out.push({
      tid: r.tid,
      name: r.name,
      size: r.size,
      received: Math.min(r.size, have.length * r.chunkSize),
      from: names.get(r.peer) ?? r.peer,
      startedAt: r.createdAt,
    });
  }
  return out.sort((a, b) => a.startedAt - b.startedAt);
}

/** Records that are unfinished and older than `maxAgeMs`. */
export const stalePartials = (
  records: readonly TransferRecord[],
  now: number,
  maxAgeMs: number = PARTIAL_MAX_AGE_MS,
  exclude: ReadonlySet<string> = new Set(),
): TransferRecord[] =>
  records.filter(
    (r) => r.state === "receiving" && now - r.createdAt > maxAgeMs && !exclude.has(r.tid),
  );

/** Deletes stale unfinished transfers; returns how many went. Verified records are never touched. */
export async function expirePartials(
  store: TransferStore,
  now: number,
  exclude: ReadonlySet<string> = new Set(),
  maxAgeMs: number = PARTIAL_MAX_AGE_MS,
): Promise<number> {
  const stale = stalePartials(await store.list(), now, maxAgeMs, exclude);
  for (const r of stale) await store.delete(r.tid);
  return stale.length;
}

/** Deletes one unfinished transfer (the user's Discard). A verified record is left alone; returns whether one went. */
export async function discardPartial(store: TransferStore, tid: string): Promise<boolean> {
  const r = await store.get(tid);
  if (r?.state !== "receiving") return false;
  await store.delete(tid);
  return true;
}

/**
 * Whether `size` more bytes fit in this origin's storage, with some headroom; true when the browser cannot tell.
 * `estimate` is `navigator.storage.estimate` (injected for tests).
 */
export async function storageFits(
  size: number,
  estimate: (() => Promise<StorageEstimate>) | undefined,
): Promise<boolean> {
  if (!estimate) return true;
  try {
    const { quota, usage } = await estimate();
    if (quota === undefined || usage === undefined) return true;
    return quota - usage >= size + STORAGE_HEADROOM_BYTES;
  } catch {
    return true;
  }
}
