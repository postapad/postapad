// Shared helpers for the transfer tests.
import { expect } from "vitest";
import { createHash } from "node:crypto";
import type { Channel, Off, TransferRecord, TransferStore } from "../src";
import { type TransferMessage, decodeTransferMessage, encodeTransferMessage } from "../src";
import { bytes, hex } from "./session-helpers";

export const sha256 = (data: Uint8Array): Promise<Uint8Array> =>
  Promise.resolve(new Uint8Array(createHash("sha256").update(data).digest()));

/** A pause that lets promise chains (store writes, hashing) run. */
export const pause = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** Deterministic pseudo-random bytes. */
export function randomBytes(n: number, seed: number): Uint8Array {
  let x = seed >>> 0;
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

/** JSON form used by fixtures/transfer/*.json (ids, hashes and data as hex). */
export type JsonMessage = Record<string, unknown> & { t: string };

export function fromJson(j: JsonMessage, defaultTid: string): TransferMessage {
  const tid = bytes((j.tid as string | undefined) ?? defaultTid);
  const sha = j.sha256 as string | undefined;
  switch (j.t) {
    case "offer":
      return {
        t: "offer",
        tid,
        size: j.size as number,
        chunkSize: j.chunkSize as number,
        sha256: bytes(sha ?? ""),
        name: j.name as string,
      };
    case "accept":
    case "have":
      return {
        t: j.t,
        tid,
        have: (j.have as [number, number][]).map(([start, end]) => ({ start, end })),
      };
    case "chunk":
      return { t: "chunk", tid, index: j.index as number, data: bytes(j.data as string) };
    case "done":
      return { t: "done", tid, status: j.status as number };
    default:
      return { t: "cancel", tid, reason: j.reason as number };
  }
}

export function toJson(m: TransferMessage): JsonMessage {
  const tid = hex(m.tid);
  switch (m.t) {
    case "offer":
      return {
        t: "offer",
        tid,
        size: m.size,
        chunkSize: m.chunkSize,
        sha256: hex(m.sha256),
        name: m.name,
      };
    case "accept":
    case "have":
      return { t: m.t, tid, have: m.have.map((r) => [r.start, r.end]) };
    case "chunk":
      return { t: "chunk", tid, index: m.index, data: hex(m.data) };
    default:
      return { ...m, tid };
  }
}

/** A channel that records what is sent and lets a test push messages in. Sends resolve at once. */
export class FakeChannel implements Channel {
  readonly name = "transfer";
  readonly sent: Uint8Array[] = [];
  private listeners = new Set<(m: Uint8Array, id: string) => void>();
  send(message: Uint8Array): Promise<void> {
    this.sent.push(message.slice());
    return Promise.resolve();
  }
  onMessage(l: (m: Uint8Array, id: string) => void): Off {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  push(m: TransferMessage): void {
    const raw = encodeTransferMessage(m);
    for (const l of [...this.listeners]) l(raw, "x");
  }
  /** Messages sent since the last call, decoded. */
  take(): TransferMessage[] {
    return this.sent.splice(0).map(decodeTransferMessage);
  }
}

const record = (tid: string): TransferRecord => ({
  tid,
  peer: "p",
  name: "n",
  size: 4,
  chunkSize: 2,
  sha256: "00".repeat(32),
  state: "receiving",
  createdAt: 5,
});

/** What every `TransferStore` must do; the web adapter's test runs the same function over IndexedDB. */
export async function storeContract(open: () => TransferStore): Promise<void> {
  const s = open();
  expect(await s.get("a")).toBeNull();
  await s.put(record("a"));
  await s.put(record("b"));
  expect(await s.get("a")).toEqual(record("a"));
  expect((await s.list()).map((r) => r.tid).sort()).toEqual(["a", "b"]);
  await s.putChunk("a", 2, Uint8Array.of(3));
  await s.putChunk("a", 0, Uint8Array.of(1, 2));
  await s.putChunk("a", 0, Uint8Array.of(9, 9));
  expect(await s.chunkIndexes("a")).toEqual([0, 2]);
  expect((await s.readChunks("a")).map((c) => [...c])).toEqual([[9, 9], [3]]);
  expect(await s.chunkIndexes("b")).toEqual([]);
  await s.put({ ...record("a"), state: "verified" });
  expect((await s.get("a"))?.state).toBe("verified");
  expect(await s.chunkIndexes("a")).toEqual([0, 2]);
  await s.delete("a");
  expect(await s.get("a")).toBeNull();
  expect(await s.chunkIndexes("a")).toEqual([]);
  expect(await s.get("b")).not.toBeNull();
  await s.delete("missing");
}
