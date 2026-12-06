// Vault choice for the desktop app. Paths never reach the page: a vault is a name and an opaque id, and the shell
// switches every window (it reloads them) once a vault is open.
import type { DesktopOs, VaultRef } from "@postapad/core";
import { flushAll } from "../update/check";
import type { DesktopApi } from "../platform";

export interface VaultChoice {
  current: VaultRef | null;
  recent: VaultRef[];
}

export async function loadVaults(api: DesktopApi): Promise<VaultChoice> {
  const [current, recent] = await Promise.all([api.vault.current(), api.vault.recent()]);
  return { current, recent };
}

/** The default folder as shown to the user. */
export const defaultFolderLabel = (os: DesktopOs): string =>
  os === "windows" ? "Documents\\Postapad" : "Documents/Postapad";

/**
 * Runs a vault change. Text typed a moment ago is written first, so that nothing waits in the old vault's pending
 * copy while the window reloads. A refusal (the shell already told the user why) leaves things as they were.
 */
export async function changeVault(change: () => Promise<unknown>): Promise<boolean> {
  await flushAll();
  try {
    return (await change()) !== null;
  } catch (err) {
    console.warn("vault change refused", err);
    return false;
  }
}

/** Pure part of the dialog: what the recent list offers. */
export function openableRecent(recent: readonly VaultRef[], current: VaultRef | null): VaultRef[] {
  return recent.filter((v) => v.id !== current?.id);
}
