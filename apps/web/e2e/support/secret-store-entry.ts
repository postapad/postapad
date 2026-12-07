// Bundled for the browser by secret-store.spec.ts: the secret stores over the real IndexedDB, exposed on `window.__secrets`.
import {
  SECRETS_DB_NAME,
  createIdbSecretBackend,
  createWrappedSecretStore,
} from "../../src/ai/secret-store";
import { openSecretStore } from "../../src/git/secret-store";
import type { WrappedTokenRecord } from "../../src/git/token-vault";

// A new store per call: nothing is cached in memory, so a read after a reload really comes from IndexedDB.
const ai = () => createWrappedSecretStore(createIdbSecretBackend());

(window as unknown as { __secrets: unknown }).__secrets = {
  setAi: (name: string, value: string) => ai().set(name, value),
  getAi: (name: string) => ai().get(name),
  removeAi: (name: string) => ai().remove(name),
  /** The stored record as text (the sealed bytes), to assert it holds no plaintext. */
  async rawAiRecord(name: string): Promise<string> {
    const rec = (await createIdbSecretBackend().get(`secret:${name}`)) as {
      iv: Uint8Array;
      data: ArrayBuffer;
    };
    return `${SECRETS_DB_NAME}:${new TextDecoder("latin1").decode(rec.data)}`;
  },
  async gitRoundTrip(db: string): Promise<boolean> {
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    const rec = {
      v: 1,
      key,
      iv: new Uint8Array(12),
      data: new ArrayBuffer(4),
      target: { owner: "o", repo: "r" },
      expiresAt: null,
    } as unknown as WrappedTokenRecord;
    await openSecretStore(db).put(rec);
    const back = await openSecretStore(db).get();
    await openSecretStore(db).delete();
    const gone = await openSecretStore(db).get();
    return back !== null && back.v === 1 && back.data.byteLength === 4 && gone === null;
  },
};
