// The desktop `StorageBackend`: the sidecar client over the preload transport. One connection per window.
import type { StorageBackend } from "@postapad/core";
import { SidecarBackend, SidecarLink } from "@postapad/sidecar-client";
import type { DesktopApi } from "../platform";
import { noteVaultReadOnly, trackLink } from "./status";
import { createPreloadTransport } from "./transport";

export async function openDesktopBackend(api: DesktopApi): Promise<StorageBackend> {
  const session = await api.backend.open();
  const link = new SidecarLink(createPreloadTransport(api), { epoch: session.epoch });
  const untrack = trackLink(link);
  noteVaultReadOnly(session.hello.vault.readOnly);
  return new SidecarBackend(link, session.conn, session.hello, {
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
