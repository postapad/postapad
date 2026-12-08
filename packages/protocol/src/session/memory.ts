// In-memory L0 link pair for tests and for chaos wrappers. Frames wait in a queue that the test can
// inspect, drop, duplicate or reorder before delivering them with `flush`; nothing depends on timing.

import type { Link, LinkKind, Off } from "../transport";

export type MemorySide = "a" | "b";

export interface QueuedFrame {
  /** The side that sent it; it is delivered to the other side. */
  from: MemorySide;
  bytes: Uint8Array;
}

export interface MemoryLinkPair {
  a: Link;
  b: Link;
  /** Frames sent and not yet delivered, oldest first. Tests may edit this array. */
  queue: QueuedFrame[];
  /** Delivers queued frames (including ones sent while delivering) until the queue is empty or `max` were delivered. */
  flush(max?: number): number;
  /** Closes both ends at once, dropping queued frames, as a broken connection would. */
  cut(reason?: string): void;
  readonly closed: boolean;
}

export interface MemoryLinkOptions {
  kind?: LinkKind;
  /** Deliver on a microtask after each send instead of waiting for `flush`. */
  auto?: boolean;
}

export function memoryLinkPair(options: MemoryLinkOptions = {}): MemoryLinkPair {
  const kind = options.kind ?? "memory";
  const bytesListeners: Record<MemorySide, Set<(bytes: Uint8Array) => void>> = {
    a: new Set(),
    b: new Set(),
  };
  const closeListeners: Record<MemorySide, Set<(reason: string) => void>> = {
    a: new Set(),
    b: new Set(),
  };
  let closed = false;
  /** `close()` was called: queued frames are still delivered, then both ends close. */
  let closing = false;
  let scheduled = false;

  const schedule = () => {
    if (!options.auto || scheduled) return;
    scheduled = true;
    void Promise.resolve().then(() => {
      scheduled = false;
      pair.flush();
    });
  };

  const pair: MemoryLinkPair = {
    a: side("a"),
    b: side("b"),
    queue: [],
    flush(max = 100000) {
      let n = 0;
      while (!closed && n < max) {
        const f = pair.queue.shift();
        if (!f) break;
        n++;
        const to: MemorySide = f.from === "a" ? "b" : "a";
        for (const l of [...bytesListeners[to]]) l(f.bytes);
      }
      if (closing && pair.queue.length === 0) pair.cut("closed");
      return n;
    },
    cut(reason = "cut") {
      if (closed) return;
      closed = true;
      pair.queue.length = 0;
      for (const s of ["a", "b"] as const) for (const l of [...closeListeners[s]]) l(reason);
    },
    get closed() {
      return closed;
    },
  };

  function side(me: MemorySide): Link {
    return {
      kind,
      send(bytes: Uint8Array) {
        if (closed || closing) return;
        pair.queue.push({ from: me, bytes: bytes.slice() });
        schedule();
      },
      onBytes(listener: (bytes: Uint8Array) => void): Off {
        bytesListeners[me].add(listener);
        return () => bytesListeners[me].delete(listener);
      },
      onClose(listener: (reason: string) => void): Off {
        closeListeners[me].add(listener);
        return () => closeListeners[me].delete(listener);
      },
      /** Graceful: frames already sent are still delivered (on the next flush), then both ends close. */
      close() {
        if (closed || closing) return;
        if (pair.queue.length === 0) {
          pair.cut("closed");
          return;
        }
        closing = true;
        schedule();
      },
    };
  }

  return pair;
}
