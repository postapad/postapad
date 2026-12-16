// Wraps a storage backend so that every operation is logged: its name, the note id (the first argument when it is an
// id), how long it took and whether it worked. Arguments and results (the notes' text) are never looked at.
import type { StorageBackend } from "@postapad/core";
import { log } from "./log";
import { errorClass } from "./log-core";

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
const READS = new Set(["list", "read", "readMany", "capabilities", "search", "listAttachments"]);

export function logStorage<T extends StorageBackend>(backend: T): T {
  return new Proxy(backend, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== "function" || typeof prop !== "string") return value;
      return (...args: unknown[]): unknown => {
        const t0 = performance.now();
        const first = args[0];
        const id = typeof first === "string" && ULID.test(first) ? first : undefined;
        // Anything else (a note body, a group name) is only described by its type and length.
        const arg =
          first === undefined || id !== undefined
            ? undefined
            : typeof first === "string"
              ? `string:${String(first.length)}`
              : typeof first;
        const level = READS.has(prop) ? "debug" : "info";
        let result: unknown;
        try {
          result = (value as (...a: unknown[]) => unknown).apply(target, args);
        } catch (err) {
          log.warn("storage", prop, { id, arg, ms: 0, ok: false, error: errName(err) });
          throw err;
        }
        if (!(result instanceof Promise)) return result;
        return (result as Promise<unknown>).then(
          (r) => {
            log[level]("storage", prop, {
              id,
              arg,
              ms: Math.round(performance.now() - t0),
              ok: true,
            });
            return r;
          },
          (err: unknown) => {
            log.warn("storage", prop, {
              id,
              ms: Math.round(performance.now() - t0),
              ok: false,
              error: errName(err),
            });
            throw err;
          },
        );
      };
    },
  });
}

const errName = (e: unknown): string => errorClass(e);
