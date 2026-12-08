// Web Worker: opens an encrypted share bundle with a passphrase (age, scrypt) or this device's own key. scrypt is
// slow on purpose, so this runs off the page's thread. The secret arrives in the one message, lives only in this
// worker, and is never logged or stored; only an error code goes back.
import { decryptShareBundle } from "@postapad/core/share/age";

interface Scope {
  onmessage:
    ((e: { data: { data: Uint8Array; passphrase?: string; identity?: string } }) => void) | null;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}
const scope = globalThis as unknown as Scope;

scope.onmessage = (e) => {
  const { data, passphrase, identity } = e.data;
  decryptShareBundle(data, {
    ...(passphrase !== undefined ? { passphrase } : {}),
    ...(identity !== undefined ? { identities: [identity] } : {}),
  }).then(
    (bytes) => scope.postMessage({ ok: true, bytes }, [bytes.buffer as ArrayBuffer]),
    (err: unknown) => {
      const code = (err as { code?: unknown } | null)?.code;
      scope.postMessage({ ok: false, code: typeof code === "string" ? code : "failed" });
    },
  );
};
