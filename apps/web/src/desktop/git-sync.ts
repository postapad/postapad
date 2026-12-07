// Desktop pieces of the git backup composition (docs/GIT-SYNC.md sections 3.3 and 6). The engine itself, the page's
// lock and the GitHub transport (the bridge's `github.request`) are the same as on the web.
import type { StorageBackend } from "@postapad/core";
import { vaultJson } from "@postapad/git-sync";
import { SidecarBackend } from "@postapad/sidecar-client";

/**
 * The text of the open vault's `.postapad/vault.json` for the first push into a repository without one. The sidecar
 * writes this file in the same canonical form when it creates the vault, with the vault's id. `undefined` for a
 * storage that is not a sidecar vault, and for a read-only vault (its id is only a placeholder for this process).
 */
export function desktopVaultJsonText(
  storage: StorageBackend,
): (() => Promise<string | null>) | undefined {
  if (!(storage instanceof SidecarBackend)) return undefined;
  const { id, readOnly } = storage.vault;
  if (readOnly) return undefined;
  return () => Promise.resolve(vaultJson({ id, fileNaming: "title", renameOnTitleChange: true }));
}
