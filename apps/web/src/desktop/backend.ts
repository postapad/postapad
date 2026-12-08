// The desktop `StorageBackend`: the sidecar client over the preload transport. One connection per window.
import type { StorageBackend } from "@postapad/core";
import { SidecarBackend, SidecarLink, type LedgerMemory } from "@postapad/sidecar-client";
import type { DesktopApi } from "../platform";
import { noteVaultReadOnly, trackLink } from "./status";
import { createPreloadTransport } from "./transport";

/**
 * This device's history ledger of a folder vault: its id and whether appending is on, kept per vault id in the
 * device's own storage, never in the vault (docs/LEDGER.md 4.1). An unavailable store means the ledger lasts the
 * session; turning the setting on again then starts a new one.
 */
function ledgerMemoryFor(vaultId: string): LedgerMemory {
  const key = `postapad:ledger:${vaultId}`;
  const store = (): Storage | undefined => globalThis.localStorage;
  return {
    load() {
      try {
        const raw: unknown = JSON.parse(store()?.getItem(key) ?? "null");
        if (typeof raw !== "object" || raw === null) return null;
        const { ledgerId, enabled } = raw as Record<string, unknown>;
        return typeof ledgerId === "string" && typeof enabled === "boolean"
          ? { ledgerId, enabled }
          : null;
      } catch {
        return null;
      }
    },
    save(memo) {
      try {
        store()?.setItem(key, JSON.stringify({ ledgerId: memo.ledgerId, enabled: memo.enabled }));
      } catch {
        /* storage unavailable: see above */
      }
    },
  };
}

export async function openDesktopBackend(api: DesktopApi): Promise<StorageBackend> {
  const session = await api.backend.open();
  const link = new SidecarLink(createPreloadTransport(api), { epoch: session.epoch });
  const untrack = trackLink(link);
  noteVaultReadOnly(session.hello.vault.readOnly);
  return new SidecarBackend(link, session.conn, session.hello, {
    ledgerMemory: ledgerMemoryFor(session.hello.vault.id),
    onClose: async () => {
      untrack();
      try {
        await api.backend.close();
      } finally {
        link.dispose();
      }
    },
  });
}
