// Copying the label definitions (the vault file labels.json) from one vault to another, for "copy note settings".
import { LABELS_FILE_NAME, StorageError, type StorageBackend } from "@postapad/core";

/** Copies labels.json from `from` to `to`. Returns false when there is nothing to copy or either side cannot hold vault files. */
export async function copyLabelsFile(from: StorageBackend, to: StorageBackend): Promise<boolean> {
  if (!from.capabilities.vaultFiles || !to.capabilities.vaultFiles) return false;
  let text: string;
  try {
    text = (await from.readVaultFile(LABELS_FILE_NAME)).text;
  } catch (err) {
    if (err instanceof StorageError && err.code === "not-found") return false;
    throw err;
  }
  await to.writeVaultFile(LABELS_FILE_NAME, text, { expectedRev: null });
  return true;
}
