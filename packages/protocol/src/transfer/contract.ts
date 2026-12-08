// What every `TransferStore` must do, as a function with no test framework: it returns the broken rules (empty when
// the store is right). The protocol tests run it over `MemoryTransferStore`; the web app's browser tests run it over
// the IndexedDB store in each engine. Contract: docs/TRANSFER.md section 5.
import type { TransferRecord, TransferStore } from "./store";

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

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * Runs the store contract on a fresh, empty store. `reopen` gives a second store over the same data, as a reload
 * would. Resolves with the failed checks, in order.
 */
export async function transferStoreContract<S extends TransferStore>(
  open: () => S,
  reopen: (store: S) => TransferStore,
): Promise<string[]> {
  const failures: string[] = [];
  const check = (ok: boolean, what: string): void => {
    if (!ok) failures.push(what);
  };
  const s = open();
  check((await s.get("a")) === null, "get of an unknown id is null");
  await s.put(record("a"));
  await s.put(record("b"));
  check(same(await s.get("a"), record("a")), "get returns the record put");
  check(same((await s.list()).map((r) => r.tid).sort(), ["a", "b"]), "list returns every record");
  await s.putChunk("a", 2, Uint8Array.of(3));
  await s.putChunk("a", 0, Uint8Array.of(1, 2));
  await s.putChunk("a", 0, Uint8Array.of(9, 9));
  check(same(await s.chunkIndexes("a"), [0, 2]), "chunkIndexes are ascending and unique");
  check(
    same(
      (await s.readChunks("a")).map((c) => [...c]),
      [[9, 9], [3]],
    ),
    "readChunks returns chunks in index order, a stored index replaced",
  );
  check(same(await s.chunkIndexes("b"), []), "chunks belong to their own transfer");
  await s.put({ ...record("a"), state: "verified" });
  check((await s.get("a"))?.state === "verified", "put replaces a record");
  check(same(await s.chunkIndexes("a"), [0, 2]), "replacing a record keeps its chunks");
  await s.delete("a");
  check((await s.get("a")) === null, "delete removes the record");
  check(same(await s.chunkIndexes("a"), []), "delete removes the chunks");
  check((await s.get("b")) !== null, "delete leaves other transfers alone");
  try {
    await s.delete("missing");
  } catch {
    failures.push("delete of an unknown id resolves");
  }
  // A second store over the same data (a reload) sees what the first one stored.
  await s.putChunk("b", 1, Uint8Array.of(7));
  const again = reopen(s);
  check(same(await again.chunkIndexes("b"), [1]), "a reopened store sees stored chunks");
  check((await again.get("b"))?.tid === "b", "a reopened store sees stored records");
  await again.delete("b");
  return failures;
}
