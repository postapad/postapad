// Where the token comes from (docs/GIT-SYNC.md section 6). An AuthProvider is used by a transport
// implementation, never by the engine. On desktop it lives in Electron main; the renderer only sees
// `AuthStatus` through the preload bridge.

import type { EpochMs } from "@postapad/core";

/** `pat`: a pasted fine-grained token. `github-app-web`: GitHub App code flow with PKCE through a token
 * exchange endpoint. `github-app-device`: GitHub App device flow (desktop, no server). */
export type AuthProviderId = "pat" | "github-app-web" | "github-app-device";

/** What the settings page may show. Never contains the token. */
export interface AuthStatus {
  readonly state: "signed-out" | "signed-in" | "expired";
  /** GitHub login of the token's user, when known. */
  readonly login: string | null;
  /** When the access token expires, or `null` for no expiry or unknown. */
  readonly expiresAt: EpochMs | null;
  /** The token is kept for this session only (no safe storage, or the user chose not to remember it). */
  readonly sessionOnly: boolean;
}

export interface AuthProvider {
  readonly id: AuthProviderId;
  status(): Promise<AuthStatus>;
  /** A valid access token. Rejects with `signed-out` (or `unauthorized` after a failed refresh). */
  getToken(): Promise<string>;
  /** Exchanges the refresh token for a new access token (GitHub App providers only). */
  refresh?(): Promise<AuthStatus>;
  /** Starts an interactive sign-in (GitHub App providers only). */
  signIn?(): Promise<AuthStatus>;
  /** Forgets the token on this device (and revokes it where the provider can). */
  signOut(): Promise<void>;
}
