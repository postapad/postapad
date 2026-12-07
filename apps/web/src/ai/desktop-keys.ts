// Desktop key store: the key goes once to the main process (OS keychain) and is never readable again. Requests carry
// the placeholder; main swaps the stored key in, only for URLs inside the provider's base URL
// and only while that base has the origin the key was set for.
import { AI_KEY_PLACEHOLDER, type AiKeyStore } from "@postapad/core";
import type { DesktopAi } from "../platform";
import { whenDesktopAiDeclared } from "./desktop-transport";

/**
 * `getBase` returns the provider's configured base URL. Main binds a stored key to the base origin this window
 * registered when the key is set, so the base is registered first (after the page's startup declaration, which main
 * needs before it accepts a base); a key set for one origin is never sent to another.
 */
export function createDesktopKeyStore(
  ai: DesktopAi,
  getBase?: (providerId: string) => string | null,
): AiKeyStore {
  return {
    has: (providerId) => ai.keys.has(providerId),
    // `remember` is ignored: the desktop always keeps the key in the keychain.
    set: async (providerId, key) => {
      const base = getBase?.(providerId) ?? null;
      if (base !== null) {
        await whenDesktopAiDeclared();
        await ai.configure(providerId, base);
      }
      await ai.keys.set(providerId, key);
    },
    remove: (providerId) => ai.keys.remove(providerId),
    forRequest: async (providerId) => ((await ai.keys.has(providerId)) ? AI_KEY_PLACEHOLDER : null),
  };
}
