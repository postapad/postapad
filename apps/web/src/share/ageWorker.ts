// Web Worker: encrypts a share bundle with a passphrase (age, scrypt). scrypt is slow on purpose, so this runs off
// the page's thread. The passphrase arrives in the one message, lives only in this worker, and is never logged or stored.
import { encryptShareBundle } from "@postapad/core/share/age";

interface Scope {
  onmessage: ((e: { data: { plain: Uint8Array; passphrase: string } }) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}
const scope = globalThis as unknown as Scope;

scope.onmessage = (e) => {
  const { plain, passphrase } = e.data;
  encryptShareBundle(plain, { passphrase }).then(
    (bytes) => scope.postMessage({ ok: true, bytes }, [bytes.buffer as ArrayBuffer]),
    (err: unknown) => {
      // Only the error's code (never its message or the input) goes back.
      const code = (err as { code?: unknown } | null)?.code;
      scope.postMessage({ ok: false, code: typeof code === "string" ? code : "failed" });
    },
  );
};
