// E2E-only hook (production builds made with VITE_E2E=1, see main.tsx): drives this device's sharing identity and the
// paired-devices store through their real IndexedDB stores and the real lazily loaded crypto build. Nothing here
// exists in normal builds.
import { DEVICE_SECRETS_DB } from "@postapad/core";
import { createIdbSecretBackend } from "../ai/secret-store";
import { createDevicesStore, createIdbDevicesBackend, type PairVia } from "./devices-store";
import { deviceIdentity, IDENTITY_SECRET_NAME } from "./identity";

const hex = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const bytes = (h: string): Uint8Array =>
  new Uint8Array((h.match(/../g) ?? []).map((x) => parseInt(x, 16)));

export interface ShareTestHook {
  /** The identity as hex (private keys included, so a test can look for them in storage), creating it if needed. */
  ensureIdentity(): Promise<{
    deviceId: string;
    noisePublic: string;
    agePublic: string;
    noisePrivate: string;
    agePrivate: string;
    json: string;
  }>;
  loadIdentity(): Promise<{ deviceId: string; noisePublic: string } | null>;
  fingerprint(noisePublicHex: string): Promise<string>;
  resetIdentity(): Promise<void>;
  /** Every byte stored for the identity record, as latin1 text with the record's shape (keys of the stored object). */
  rawIdentityRecord(): Promise<{ db: string; keys: string[]; iv: string; data: string } | null>;
  savePair(p: {
    deviceId: string;
    name: string;
    noisePublic: string;
    agePublic: string;
    via: PairVia;
  }): Promise<void>;
  listPairs(): Promise<{ deviceId: string; name: string; lastSeen: number | null }[]>;
  removePair(deviceId: string): Promise<void>;
}

export function installShareTestHook(): void {
  const pairs = () => createDevicesStore(createIdbDevicesBackend(), null);
  const hook: ShareTestHook = {
    async ensureIdentity() {
      const k = await deviceIdentity().ensure();
      return {
        deviceId: k.deviceId,
        noisePublic: hex(k.noisePublic),
        agePublic: hex(k.agePublic),
        noisePrivate: hex(k.noisePrivate),
        agePrivate: hex(k.agePrivate),
        json: JSON.stringify(k),
      };
    },
    async loadIdentity() {
      const id = await deviceIdentity().load();
      return id ? { deviceId: id.deviceId, noisePublic: hex(id.noisePublic) } : null;
    },
    fingerprint: (h) => deviceIdentity().fingerprint(bytes(h)),
    resetIdentity: () => deviceIdentity().reset(),
    async rawIdentityRecord() {
      const rec = await createIdbSecretBackend().get(`secret:${IDENTITY_SECRET_NAME}`);
      if (typeof rec !== "object" || rec === null) return null;
      const r = rec as { iv: Uint8Array; data: ArrayBuffer };
      const latin1 = (b: ArrayBuffer | Uint8Array) => new TextDecoder("latin1").decode(b);
      return {
        db: DEVICE_SECRETS_DB,
        keys: Object.keys(rec),
        iv: hex(r.iv),
        data: latin1(r.data) + hex(new Uint8Array(r.data)),
      };
    },
    async savePair(p) {
      await pairs().save({
        deviceId: p.deviceId,
        name: p.name,
        noisePublic: bytes(p.noisePublic),
        agePublic: bytes(p.agePublic),
        pairedAt: Date.now(),
        via: p.via,
        lastSeen: null,
      });
    },
    async listPairs() {
      return (await pairs().list()).map((r) => ({
        deviceId: r.deviceId,
        name: r.name,
        lastSeen: r.lastSeen,
      }));
    },
    removePair: (id) => pairs().remove(id),
  };
  (window as unknown as { __postapadShareTest: ShareTestHook }).__postapadShareTest = hook;
}
