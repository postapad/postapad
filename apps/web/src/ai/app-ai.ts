// The window's AI wiring for the settings UI: the shared secret store (panel host), the key store of this platform and a
// runtime built from the current settings (null while AI is off or no provider is usable; AI stays invisible until configured).
import type { AiKeyStore } from "@postapad/core";
import { getPlatform } from "../platform";
import { getSettings } from "../settings/store";
import { createDesktopKeyStore } from "./desktop-keys";
import { createAiRuntime, webKeyStoreFor, type AiRuntime } from "./runtime";
import { webSecretStore } from "./panel/host";

const baseOf = (id: string): string | null =>
  getSettings().ai.providers.find((p) => p.id === id)?.baseUrl ?? null;

/** Key store for this platform: the keychain through main on the desktop, memory + optional sealed copy on the web. */
export function appKeyStore(): AiKeyStore {
  const desktop = getPlatform().desktop;
  return desktop?.ai ? createDesktopKeyStore(desktop.ai, baseOf) : webKeyStoreFor(webSecretStore());
}

/** A runtime over the current settings, or null while the gate is closed. */
export function currentAiRuntime(): AiRuntime | null {
  const desktop = getPlatform().desktop;
  if (desktop && !desktop.ai) return null; // a shell without the AI bridge
  return createAiRuntime({
    settings: () => getSettings().ai,
    platform: desktop?.ai
      ? { kind: "desktop", ai: desktop.ai }
      : { kind: "web", secrets: webSecretStore() },
    keys: appKeyStore(),
  });
}
