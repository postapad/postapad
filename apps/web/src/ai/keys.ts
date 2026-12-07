// Web key store (K-2): a key lives in memory of this window (gone on reload) unless the provider asks to remember
// it, then it is also sealed in IndexedDB. Never in localStorage, settings, logs, URLs or job data (keys never reach logs, exports or URLs).
import type { AiKeyStore } from "@postapad/core";
import type { SecretStore } from "./secret-store";

const secretName = (providerId: string): string => `ai:${providerId}`;

export function createWebKeyStore(secrets: SecretStore): AiKeyStore {
  const memory = new Map<string, string>();
  // Bumped by every set/remove: a read that started earlier must not put its (older) result back in memory.
  const generation = new Map<string, number>();
  // Storage writes of one provider run in call order.
  const tails = new Map<string, Promise<unknown>>();
  const gen = (id: string): number => generation.get(id) ?? 0;
  const bump = (id: string): void => void generation.set(id, gen(id) + 1);
  const serial = <T>(id: string, op: () => Promise<T>): Promise<T> => {
    const run = (tails.get(id) ?? Promise.resolve()).then(op, op);
    tails.set(
      id,
      run.catch(() => undefined),
    );
    return run;
  };

  return {
    async has(providerId) {
      return memory.has(providerId) || (await secrets.has(secretName(providerId)));
    },
    async set(providerId, key, remember) {
      bump(providerId);
      memory.set(providerId, key); // the session copy first: it works even when storage does not
      if (remember) {
        await serial(providerId, () => secrets.set(secretName(providerId), key));
        return;
      }
      try {
        // an earlier remembered copy must not outlive the choice
        await serial(providerId, () => secrets.remove(secretName(providerId)));
      } catch {
        console.warn("Could not remove the remembered copy of an AI key from this device.");
      }
    },
    async remove(providerId) {
      bump(providerId);
      memory.delete(providerId);
      await serial(providerId, () => secrets.remove(secretName(providerId)));
    },
    async forRequest(providerId) {
      const live = memory.get(providerId);
      if (live !== undefined) return live;
      const started = gen(providerId);
      const stored = await secrets.get(secretName(providerId));
      if (gen(providerId) !== started) return memory.get(providerId) ?? null; // overtaken by a set/remove
      if (stored !== null) memory.set(providerId, stored);
      return stored;
    },
  };
}
