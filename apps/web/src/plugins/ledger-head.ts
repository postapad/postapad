// The history ledger's head as plugins see it (`ledger.head`): `(seq, hash)` of the last line of this device's ledger,
// or null while the ledger is off, has no lines, or the storage backend has none.
import type { StorageBackend } from "@postapad/core";

export async function ledgerHeadOf(
  backend: Pick<StorageBackend, "capabilities" | "ledgerStatus">,
): Promise<{ seq: number; hash: string } | null> {
  if (backend.capabilities.ledger !== true || !backend.ledgerStatus) return null;
  try {
    const s = await backend.ledgerStatus();
    return s.enabled && s.head !== null ? { seq: s.head.seq, hash: s.head.entryHash } : null;
  } catch {
    return null;
  }
}
