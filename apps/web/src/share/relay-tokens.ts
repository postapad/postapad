// Access tokens of relays that run in token mode (Settings > Sharing). A token is a secret: it is sealed in the device's
// key store (IndexedDB `postapad-secrets`, like the AI keys), never kept in the settings, never exported with them, never
// put in a URL or a log. The relay client sends it once, in the first frame (`hello`), over the relay's own connection.
import {
  createIdbSecretBackend,
  createWrappedSecretStore,
  type SecretStore,
} from "../ai/secret-store";
import { parseRelayUrl } from "../net/relay/origins";

/** Longest token the relay protocol carries (visible ASCII only). */
export const RELAY_TOKEN_MAX = 256;

/** True for a token the relay protocol can carry: 1-256 visible ASCII characters, no spaces. */
export function validRelayToken(token: string): boolean {
  return token.length >= 1 && token.length <= RELAY_TOKEN_MAX && /^[\x21-\x7e]+$/.test(token);
}

/** The key store entry of a relay's token: by the relay's origin, so `wss://r.example` and `wss://r.example/` agree. */
export function relayTokenName(url: string): string | null {
  const u = parseRelayUrl(url);
  return u ? `relay:${u.origin}${u.pathname.replace(/\/+$/, "")}` : null;
}

export interface RelayTokens {
  /** Reads the tokens of `urls` from the key store into memory (call before connecting). Never rejects. */
  load(urls: readonly string[]): Promise<void>;
  /** The token for `url`, if loaded; the caller passes it to the relay client's `authToken` and nowhere else. */
  get(url: string): string | undefined;
  /** True when a token is stored for `url`. */
  has(url: string): Promise<boolean>;
  /** Stores a token; false when it is not a valid token. */
  set(url: string, token: string): Promise<boolean>;
  remove(url: string): Promise<void>;
}

export function createRelayTokens(secrets: SecretStore): RelayTokens {
  const memory = new Map<string, string>();
  return {
    async load(urls) {
      await Promise.all(
        urls.map(async (url) => {
          const name = relayTokenName(url);
          if (!name) return;
          try {
            const v = await secrets.get(name);
            if (v !== null) memory.set(name, v);
            else memory.delete(name);
          } catch {
            // An unreadable store reads as "no token": the relay then answers auth-required.
          }
        }),
      );
    },
    get(url) {
      const name = relayTokenName(url);
      return name ? memory.get(name) : undefined;
    },
    async has(url) {
      const name = relayTokenName(url);
      return name !== null && (memory.has(name) || (await secrets.has(name)));
    },
    async set(url, token) {
      const name = relayTokenName(url);
      const t = token.trim();
      if (!name || !validRelayToken(t)) return false;
      await secrets.set(name, t);
      memory.set(name, t);
      return true;
    },
    async remove(url) {
      const name = relayTokenName(url);
      if (!name) return;
      memory.delete(name);
      await secrets.remove(name);
    },
  };
}

let shared: RelayTokens | null = null;

/** This app's relay tokens over the device key store. */
export function relayTokens(): RelayTokens {
  shared ??= createRelayTokens(createWrappedSecretStore(createIdbSecretBackend()));
  return shared;
}
