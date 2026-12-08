// Helpers for the pairing unit tests: the device crypto from its file, in-memory channels and transports, and
// in-memory stores. Not imported by app code.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as glue from "@postapad/crypto-wasm";
import type { Off } from "@postapad/protocol";
import { createWrappedSecretStore, type SecretBackend } from "../../ai/secret-store";
import { deviceCryptoFrom, type DeviceCrypto } from "../crypto/loader";
import { createDevicesStore, type DevicesBackend, type DevicesStore } from "../devices-store";
import { createIdentityStore, type IdentityStore } from "../identity";
import type { PairingChannel } from "./engine";
import type { HostedNameplate, PairingTransport } from "./relay-channel";
import type { PairingDeps } from "./service";

let loaded: DeviceCrypto | null = null;
export function testCrypto(): DeviceCrypto {
  if (!loaded) {
    const wasmPath = createRequire(import.meta.url).resolve(
      "@postapad/crypto-wasm/postapad_crypto_bg.wasm",
    );
    glue.initSync({ module: readFileSync(wasmPath) });
    loaded = deviceCryptoFrom(glue);
  }
  return loaded;
}

class MemSecrets implements SecretBackend {
  m = new Map<string, unknown>();
  async get(k: string) {
    return this.m.get(k);
  }
  async put(k: string, v: unknown) {
    this.m.set(k, v);
  }
  async add(k: string, v: unknown) {
    if (this.m.has(k)) return false;
    this.m.set(k, v);
    return true;
  }
  async delete(k: string) {
    this.m.delete(k);
  }
}

export function memoryDevicesBackend(): DevicesBackend {
  const stores = new Map<string, Map<string, unknown>>();
  const s = (name: string): Map<string, unknown> => {
    let m = stores.get(name);
    if (!m) stores.set(name, (m = new Map<string, unknown>()));
    return m;
  };
  return {
    get: async (store, key) => s(store).get(key),
    getAll: async (store) => [...s(store).values()],
    put: async (store, key, value) => void s(store).set(key, structuredClone(value)),
    delete: async (store, key) => void s(store).delete(key),
    update: async (store, key, next) => {
      const v = next(s(store).get(key));
      if (v !== undefined) s(store).set(key, structuredClone(v));
    },
  };
}

/** One simulated device: its own identity and paired-devices store over memory. */
export function memoryDevice(): { identity: IdentityStore; devices: DevicesStore } {
  return {
    identity: createIdentityStore({
      secrets: createWrappedSecretStore(new MemSecrets()),
      crypto: () => Promise.resolve(testCrypto()),
    }),
    devices: createDevicesStore(memoryDevicesBackend(), null),
  };
}

/** The two ends of a pipe. Messages arrive in order, one tick later. */
export interface MemoryPipe {
  a: PairingChannel;
  b: PairingChannel;
  /** Everything sent, in order, with the sender. */
  log: { from: "a" | "b"; bytes: Uint8Array }[];
  /** Makes `side` see its peer leave. */
  leave(side: "a" | "b"): void;
  /** Makes `side` see its peer arrive. */
  arrive(side: "a" | "b"): void;
}

export function memoryPipe(
  options: {
    /** Return false to drop a message. */
    filter?: (from: "a" | "b", bytes: Uint8Array) => boolean;
    present?: boolean;
  } = {},
): MemoryPipe {
  const log: MemoryPipe["log"] = [];
  const ends = {
    a: {
      msg: new Set<(b: Uint8Array) => void>(),
      peer: new Set<(p: boolean) => void>(),
      present: options.present ?? true,
    },
    b: {
      msg: new Set<(b: Uint8Array) => void>(),
      peer: new Set<(p: boolean) => void>(),
      present: options.present ?? true,
    },
  };
  const make = (me: "a" | "b", other: "a" | "b"): PairingChannel => ({
    send: async (bytes) => {
      log.push({ from: me, bytes: bytes.slice() });
      if (options.filter && !options.filter(me, bytes)) return;
      const copy = bytes.slice();
      queueMicrotask(() => {
        for (const l of [...ends[other].msg]) l(copy);
      });
    },
    onMessage: (l): Off => {
      ends[me].msg.add(l);
      return () => void ends[me].msg.delete(l);
    },
    onPeer: (l): Off => {
      ends[me].peer.add(l);
      return () => void ends[me].peer.delete(l);
    },
    hasPeer: () => ends[me].present,
    onClose: (): Off => () => undefined,
  });
  return {
    a: make("a", "b"),
    b: make("b", "a"),
    log,
    leave(side) {
      ends[side].present = false;
      for (const l of [...ends[side].peer]) l(false);
    },
    arrive(side) {
      ends[side].present = true;
      for (const l of [...ends[side].peer]) l(true);
    },
  };
}

/**
 * A fake relay for service tests: nameplates and rooms in memory, two peers per room. As on the relay, the
 * host is alone until someone joins, the joiner finds the host present, and the host hears of the joiner
 * in a later event (a separate frame), not in the middle of the join.
 */
export function memoryRelay() {
  let next = 1;
  const rooms = new Map<string, MemoryPipe>();
  const closed: string[] = [];
  const transport = (): PairingTransport => ({
    async host(): Promise<HostedNameplate> {
      const nameplate = String(next++);
      const pipe = memoryPipe({ present: false });
      rooms.set(nameplate, pipe);
      return {
        nameplate,
        ttlSec: 600,
        channel: pipe.a,
        closeNameplate: async () => void closed.push(nameplate),
      };
    },
    async join(nameplate) {
      const pipe = rooms.get(nameplate);
      if (!pipe) throw Object.assign(new Error("unknown"), { code: "unknown-room" });
      pipe.arrive("b");
      setTimeout(() => pipe.arrive("a"), 0);
      return pipe.b;
    },
    close: () => undefined,
  });
  return { transport, closed, rooms };
}

export function testDeps(
  device: ReturnType<typeof memoryDevice>,
  relay: ReturnType<typeof memoryRelay>,
): PairingDeps {
  return {
    identity: device.identity,
    devices: device.devices,
    crypto: () => Promise.resolve(testCrypto()),
    connect: () => relay.transport(),
  };
}
