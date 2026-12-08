// Moving this tab onto a remote vault, or back to its local notes: like switching profiles, the page saves what it has,
// then reloads into the chosen vault. Forgetting a vault only removes this device's record of it.
import { closeNoteWindows } from "../windows/registry";
import { flushAll } from "../update/check";
import { forgetRemoteVault, type RemoteVaultRecord } from "../storage/remote-vaults";
import { getRemoteStatus, readRemoteChoice, writeRemoteChoice } from "./remote-status";

async function reloadInto(choice: { url: string; vault: string } | null): Promise<void> {
  await flushAll();
  await closeNoteWindows();
  writeRemoteChoice(choice);
  location.reload();
}

export const switchToRemoteVault = (r: Pick<RemoteVaultRecord, "url" | "vault">): Promise<void> =>
  reloadInto({ url: r.url, vault: r.vault });

/** Back to the local notes of this profile. */
export const leaveRemoteVault = (): Promise<void> => reloadInto(null);

/** True when this tab runs on that vault. */
export function isActiveRemote(r: Pick<RemoteVaultRecord, "url" | "vault">): boolean {
  const c = readRemoteChoice();
  return getRemoteStatus().active && c?.url === r.url && c.vault === r.vault;
}

/** Forgets the vault on this device. Nothing on the server changes. A tab that runs on it goes back to local notes. */
export async function forgetVault(r: Pick<RemoteVaultRecord, "url" | "vault">): Promise<void> {
  const active = isActiveRemote(r);
  forgetRemoteVault(r.url, r.vault);
  if (active) await leaveRemoteVault();
}
