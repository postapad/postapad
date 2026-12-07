// The writes of one IndexedDB read-write transaction, staged while its body reads and issued together at the end.
//
// Why: IndexedDB keeps a transaction alive only while requests are pending or a request's event is being handled.
// WebKit can deliver the continuation of an awaited request in a later task (seen while `window.open` runs), after
// the transaction already committed. A body that awaited between two writes would then have its first writes
// committed and the rest refused: a revision row without its text, a group without its note. So a body only reads
// (and may await its reads); every write it asks for is collected here and handed to IndexedDB in one synchronous
// run once the body returned, at a moment the transaction is active. Either it takes every write (and commits or
// aborts them together), or it takes none: when it is alive but not active right now, the writes are issued from its
// next event (IdbBackend's Tx keeps one request pending for that); when it already ended, the body runs again.

/** A staged write. `store` is an object store of the transaction. */
export type StagedWrite =
  | { readonly kind: "put"; readonly store: string; readonly value: unknown }
  | { readonly kind: "delete"; readonly store: string; readonly key: IDBValidKey | IDBKeyRange };

/** The part of `IDBTransaction` that issuing needs (a fake in unit tests). */
export interface WriteTarget {
  objectStore(name: string): {
    put(value: unknown): unknown;
    delete(key: IDBValidKey | IDBKeyRange): unknown;
  };
}

/** The transaction had ended before anything was written to it: the body can run again in a fresh one. */
export class FinishedTransaction extends Error {
  constructor() {
    super("The transaction finished before its writes.");
    this.name = "FinishedTransaction";
  }
}

/** The transaction refused the first write because it is not active right now (it is still alive): issue later. */
export class InactiveTransaction extends Error {
  constructor() {
    super("The transaction is not active right now.");
    this.name = "InactiveTransaction";
  }
}

/** A request refused because its transaction is not active at this moment (it may still be alive). */
export function isInactiveTransaction(error: unknown): boolean {
  return error instanceof DOMException && error.name === "TransactionInactiveError";
}

/** A request refused because its transaction already finished or is not active. */
export function isFinishedTransaction(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    (error.name === "InvalidStateError" || error.name === "TransactionInactiveError")
  );
}

const ignore = (): void => undefined;

export class WritePlan {
  private readonly writes: StagedWrite[] = [];
  private readonly stores = new Set<string>();
  /** Writes handed to IndexedDB; -1 while still staging. */
  private issuedCount = -1;
  private sealed = false;

  put(store: string, value: unknown): void {
    this.stage({ kind: "put", store, value });
  }

  delete(store: string, key: IDBValidKey | IDBKeyRange): void {
    this.stage({ kind: "delete", store, key });
  }

  /** True when a write to `store` is staged (a read of it now would not see that write). */
  touches(store: string): boolean {
    return this.stores.has(store);
  }

  get size(): number {
    return this.writes.length;
  }

  /** True once at least one write reached IndexedDB: from then on the body must never run again. */
  get started(): boolean {
    return this.issuedCount > 0;
  }

  /**
   * Issues every staged write, in order, in this one synchronous call (no await, so the transaction cannot end in
   * between). When the transaction refused the first write, nothing was written: `InactiveTransaction` when it is
   * only not active right now (call `issue` again from one of its events), `FinishedTransaction` when it already
   * ended. Any other failure is thrown as is, and the caller aborts the transaction.
   */
  issue(tx: WriteTarget): void {
    if (this.issuedCount > 0) throw new Error("The writes were already issued.");
    this.sealed = true;
    this.issuedCount = 0;
    for (const write of this.writes) {
      let request: unknown;
      try {
        const store = tx.objectStore(write.store);
        request = write.kind === "put" ? store.put(write.value) : store.delete(write.key);
      } catch (error) {
        if (this.issuedCount === 0 && isInactiveTransaction(error)) throw new InactiveTransaction();
        if (this.issuedCount === 0 && isFinishedTransaction(error)) throw new FinishedTransaction();
        throw error;
      }
      this.issuedCount++;
      // A failed request aborts the whole transaction (its default action); the caller sees that abort.
      if (request !== null && typeof request === "object" && "onerror" in request) {
        request.onerror = ignore;
      }
    }
  }

  private stage(write: StagedWrite): void {
    if (this.sealed) throw new Error("A write was staged after the writes were issued.");
    this.writes.push(write);
    this.stores.add(write.store);
  }
}
