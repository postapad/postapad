// The inbox: bundles that arrived whole from paired devices and wait for the user to import them. They are the
// verified records of the transfer store (`postapad-transfers`), so they survive reloads; importing or removing one
// is the user's action and deletes its record. Nothing is imported without that action.
import type { TransferRecord, TransferStore } from "@postapad/protocol";
import type { PairRecord } from "../devices-store";

export interface InboxItem {
  readonly tid: string;
  /** The file name the sender gave (a label only, never a path). */
  readonly name: string;
  readonly size: number;
  /** The sending device's name, or its fingerprint when it is no longer paired. */
  readonly from: string;
  readonly receivedAt: number;
}

/** Verified transfers, newest first. `fingerprint` maps a Noise public key to its fingerprint. */
export async function listInbox(
  store: TransferStore,
  pairs: readonly PairRecord[],
  fingerprint: (noisePublic: Uint8Array) => string,
): Promise<InboxItem[]> {
  const names = new Map(pairs.map((p) => [fingerprint(p.noisePublic), p.name]));
  return (await store.list())
    .filter((r) => r.state === "verified")
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((r) => ({
      tid: r.tid,
      name: r.name,
      size: r.size,
      from: names.get(r.peer) ?? r.peer,
      receivedAt: r.createdAt,
    }));
}

const hex = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/**
 * The bytes of a verified transfer, checked once more against the SHA-256 it was offered with (storage can be
 * damaged). Null when the record is gone, not verified, or the bytes do not match.
 */
export async function readInboxBytes(
  store: TransferStore,
  tid: string,
  sha256: (data: Uint8Array) => Promise<Uint8Array>,
): Promise<{ record: TransferRecord; bytes: Uint8Array } | null> {
  const record = await store.get(tid);
  if (record?.state !== "verified") return null;
  const chunks = await store.readChunks(tid);
  const total = chunks.reduce((n, c) => n + c.length, 0);
  if (total !== record.size) return null;
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  if (hex(await sha256(bytes)) !== record.sha256) return null;
  return { record, bytes };
}

/** Removes an inbox item (the user's Import or Remove). */
export function removeInboxItem(store: TransferStore, tid: string): Promise<void> {
  return store.delete(tid);
}
