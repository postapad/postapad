// E2E-only hook (production builds made with VITE_E2E=1, see main.tsx): lets browser tests reach into the live
// session runtime of this page. Nothing here exists in normal builds.
import { transferStoreContract } from "@postapad/protocol";
import { getBackend } from "../../notes/store";
import { openTransferStore } from "../transfer-store";
import { appTransferStore, shareSessions, stallTransfersAfter, transfersStalled } from "./app";

export interface SessionTestHook {
  /** Runs the transfer store contract over a fresh IndexedDB database; resolves with the broken rules. */
  transferStoreContract(): Promise<string[]>;
  /** Holds chunk writes after `n` more stored chunks (null: never). */
  stallAfter(n: number | null): void;
  stalled(): boolean;
  /** Never open a WebRTC link here, so sessions fall back to the relay forwarder. */
  disableDirect(): void;
  /**
   * Adds an attachment of `size` pseudo-random bytes to a note. Resolves with three 32-byte slices of it (start,
   * middle, end), so a test can search recorded traffic for the plaintext bytes.
   */
  addAttachment(noteId: string, name: string, size: number): Promise<number[][]>;
  /** Stored transfers by state. */
  transfers(): Promise<{ tid: string; state: string; chunks: number }[]>;
  /** The manager's state as JSON. */
  state(): string;
}

function deleteDb(name: string): Promise<void> {
  return new Promise((resolve) => {
    const r = indexedDB.deleteDatabase(name);
    r.onsuccess = r.onerror = r.onblocked = () => resolve();
  });
}

export function installSessionTestHook(): void {
  const hook: SessionTestHook = {
    async transferStoreContract() {
      const name = `postapad-transfers-contract-${String(Date.now())}`;
      try {
        return await transferStoreContract(
          () => openTransferStore(name),
          () => openTransferStore(name),
        );
      } finally {
        await deleteDb(name);
      }
    },
    stallAfter: (n) => stallTransfersAfter(n),
    stalled: () => transfersStalled(),
    disableDirect: () => {
      shareSessions().directDisabled = true;
    },
    async addAttachment(noteId, name, size) {
      const data = new Uint8Array(size);
      let x = 0x2545f491;
      for (let i = 0; i < size; i++) {
        x ^= x << 13;
        x ^= x >>> 17;
        x ^= x << 5;
        data[i] = x & 0xff;
      }
      await getBackend().putBlob(noteId, name, data);
      const at = [0, Math.floor(size / 2), Math.max(0, size - 32)];
      return at.map((o) => Array.from(data.subarray(o, o + 32)));
    },
    async transfers() {
      const store = appTransferStore();
      const out: { tid: string; state: string; chunks: number }[] = [];
      for (const r of await store.list())
        out.push({ tid: r.tid, state: r.state, chunks: (await store.chunkIndexes(r.tid)).length });
      return out;
    },
    state: () => JSON.stringify(shareSessions().getState()),
  };
  (globalThis as unknown as { __postapadSessionTest: SessionTestHook }).__postapadSessionTest =
    hook;
}
