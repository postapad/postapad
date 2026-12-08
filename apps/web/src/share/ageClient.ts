// Encrypts bundle bytes with a passphrase in a Web Worker. The passphrase goes to the worker in one message and is
// not kept here; the worker is ended when the work is done or cancelled.

/** Why encryption did not finish: an age error code (`weak-passphrase`, ...), `failed`, or `aborted`. */
export class ShareEncryptError extends Error {
  override readonly name = "ShareEncryptError";
  constructor(readonly code: string) {
    super(code);
  }
}

type Reply = { ok: true; bytes: Uint8Array } | { ok: false; code: string };

export function encryptInWorker(
  plain: Uint8Array,
  passphrase: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ShareEncryptError("aborted"));
      return;
    }
    const worker = new Worker(new URL("./ageWorker.ts", import.meta.url), { type: "module" });
    const done = (): void => {
      signal?.removeEventListener("abort", onAbort);
      worker.terminate();
    };
    const onAbort = (): void => {
      done();
      reject(new ShareEncryptError("aborted"));
    };
    signal?.addEventListener("abort", onAbort);
    worker.onmessage = (e: MessageEvent<Reply>) => {
      done();
      if (e.data.ok) resolve(e.data.bytes);
      else reject(new ShareEncryptError(e.data.code));
    };
    worker.onerror = () => {
      done();
      reject(new ShareEncryptError("failed"));
    };
    // The bundle is copied (not transferred), so a failed attempt can be retried with the same bytes.
    worker.postMessage({ plain, passphrase });
  });
}

/** The age library, loaded when the first encrypted share needs it (it stays out of the main bundle). */
export const loadAge = (): Promise<typeof import("@postapad/core/share/age")> =>
  import("@postapad/core/share/age");

/** Why opening an encrypted bundle failed: an age error code (`wrong-key`, `not-age`, ...), `failed` or `aborted`. */
export class ShareOpenError extends Error {
  override readonly name = "ShareOpenError";
  constructor(readonly code: string) {
    super(code);
  }
}

/** How to open an encrypted bundle: a passphrase, or this device's own identity string. */
export type OpenSecret = { passphrase: string } | { identity: string };

/** Opens an encrypted bundle in a Web Worker (scrypt is slow). The secret is not kept here. */
export function decryptInWorker(
  data: Uint8Array,
  secret: OpenSecret,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ShareOpenError("aborted"));
      return;
    }
    const worker = new Worker(new URL("./ageOpenWorker.ts", import.meta.url), { type: "module" });
    const done = (): void => {
      signal?.removeEventListener("abort", onAbort);
      worker.terminate();
    };
    const onAbort = (): void => {
      done();
      reject(new ShareOpenError("aborted"));
    };
    signal?.addEventListener("abort", onAbort);
    worker.onmessage = (e: MessageEvent<Reply>) => {
      done();
      if (e.data.ok) resolve(e.data.bytes);
      else reject(new ShareOpenError(e.data.code));
    };
    worker.onerror = () => {
      done();
      reject(new ShareOpenError("failed"));
    };
    // Copied, not transferred: a wrong passphrase can be retried with the same bytes.
    worker.postMessage({ data, ...secret });
  });
}
