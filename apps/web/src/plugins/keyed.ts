// Idempotency keys of note writes (`key` of `notes.append` / `notes.create`). The host remembers the result of the last
// 1000 keyed calls per plugin for 30 days, in the plugin database on this device. A call is recorded as pending before
// anything is written; a repeat of a pending key first asks the caller whether the write already happened, so a crash
// at any point costs neither a lost nor a doubled write.
import { RpcFailure } from "@postapad/plugin-api";
import { dataKey, dataPrefix, type Kv } from "./idb";
import { INTERNAL_KEY_PREFIX } from "./storage";

export const KEY_MEMORY_COUNT = 1000;
export const KEY_MEMORY_MS = 30 * 24 * 3600 * 1000;

const CALL = `${INTERNAL_KEY_PREFIX}call:`;

type Entry =
  | { state: "pending"; at: number; pending: Record<string, unknown> }
  | { state: "done"; at: number; result: object };

export interface KeyedOps<T extends object> {
  /** What the write needs to be repeatable (note ids, a group name); stored before the write starts. */
  begin(): Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Writes and returns the result. Throws an `RpcFailure` when nothing was written. */
  write(
    pending: Record<string, unknown>,
    /** Replaces what is stored as pending, before the write that depends on it starts. */
    commit: (pending: Record<string, unknown>) => Promise<void>,
  ): Promise<T>;
  /** After an interrupted call: the result when the write already happened, else null. */
  recover(pending: Record<string, unknown>): Promise<T | null>;
}

/**
 * One call per (plugin, key) at a time across every tab and window of this origin (a Web Lock), so two instances that
 * share a device token cannot both place the same message. Without Web Locks the in-process order is all there is.
 */
async function withKeyLock<R>(
  scope: string,
  pluginId: string,
  key: string,
  run: () => Promise<R>,
): Promise<R> {
  const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
  if (!locks) return run();
  return await locks.request(`${scope}:${pluginId}:${key}`, run);
}

export class KeyedCalls {
  /** Calls of one plugin run one after the other, so two calls with one key never both write. */
  private readonly tails = new Map<string, Promise<unknown>>();

  constructor(
    private readonly kv: Kv<unknown>,
    private readonly now: () => number = Date.now,
    /** Names the Web Locks: the profile's own store name, so profiles never wait for each other. */
    private readonly lockScope = "plugin-keys",
  ) {}

  /** Runs `ops` once per `key`; without a key it just writes. A repeat returns the first result with `repeated`. */
  run<T extends object>(
    pluginId: string,
    key: string | undefined,
    ops: KeyedOps<T>,
    remember: (result: T) => boolean = () => true,
  ): Promise<T & { repeated?: true }> {
    if (key === undefined) return ops.write({}, () => Promise.resolve());
    const locked = (): Promise<T & { repeated?: true }> =>
      withKeyLock(this.lockScope, pluginId, key, () => this.once(pluginId, key, ops, remember));
    const run = (this.tails.get(pluginId) ?? Promise.resolve()).then(locked, locked);
    this.tails.set(
      pluginId,
      run.catch(() => undefined),
    );
    return run;
  }

  private async once<T extends object>(
    pluginId: string,
    key: string,
    ops: KeyedOps<T>,
    remember: (result: T) => boolean,
  ): Promise<T & { repeated?: true }> {
    const at = dataKey(pluginId, CALL + key);
    const found = (await this.kv.get(at)) as Entry | undefined;
    if (found?.state === "done" && this.now() - found.at <= KEY_MEMORY_MS) {
      return { ...(found.result as T), repeated: true };
    }
    let pending: Record<string, unknown>;
    if (found?.state === "pending") {
      pending = found.pending;
      const recovered = await ops.recover(pending);
      if (recovered) {
        await this.kv.put(at, { state: "done", at: this.now(), result: recovered } satisfies Entry);
        return { ...recovered, repeated: true };
      }
    } else {
      pending = await ops.begin();
      await this.kv.put(at, { state: "pending", at: this.now(), pending } satisfies Entry);
    }
    let result: T;
    try {
      result = await ops.write(pending, async (next) => {
        pending = next;
        await this.kv.put(at, { state: "pending", at: this.now(), pending: next } satisfies Entry);
      });
    } catch (e) {
      // A refusal means nothing was written: the key is free again. Anything else may have written: stays pending.
      if (e instanceof RpcFailure) await this.kv.delete(at);
      throw e;
    }
    if (!remember(result)) {
      // Not a finished write (read-only, failed): a later call with the key tries again.
      await this.kv.delete(at);
      return result;
    }
    await this.kv.put(at, { state: "done", at: this.now(), result } satisfies Entry);
    await this.prune(pluginId);
    return result;
  }

  /** Forgets keys older than 30 days and, beyond 1000 keys, the oldest. */
  private async prune(pluginId: string): Promise<void> {
    const rows = (await this.kv.entries(dataPrefix(pluginId) + CALL)) as [string, Entry][];
    const now = this.now();
    const live: [string, Entry][] = [];
    for (const row of rows) {
      if (now - row[1].at > KEY_MEMORY_MS) await this.kv.delete(row[0]);
      else live.push(row);
    }
    live.sort((a, b) => a[1].at - b[1].at);
    for (const [k] of live.slice(0, Math.max(0, live.length - KEY_MEMORY_COUNT))) {
      await this.kv.delete(k);
    }
  }
}
