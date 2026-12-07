// The page's one git backup controller (built on first use) and the hook components use. Nothing here makes a request:
// reading the connection and the stored state is local, and the controller contacts GitHub only when asked to.
import { useEffect, useState } from "preact/hooks";
import { profileStoreNames } from "@postapad/core";
import { getPlatform } from "../platform";
import { activeProfileId } from "../profiles/active";
import { mirrorScope } from "../storage/mirror-scope";
import { createBackupController, type BackupController, type BackupView } from "./backup";
import { gitConnectionFor, webGitConnectionDeps, type GitConnection } from "./connection";
import type { SyncStateStore } from "@postapad/git-sync";
import { createWebSyncEngine, syncBlockedReason, withGitLock } from "./engine";
import { openSyncRecordStore } from "./secret-store";
import { createDesktopSyncStateStore } from "./desktop-state-store";
import { createSyncStateStore } from "./sync-state-store";

let controller: BackupController | null = null;
let connection: GitConnection | null = null;
let syncStore: SyncStateStore | null = null;
let scopeId = "";

export function getBackup(): BackupController {
  if (controller) return controller;
  const platform = getPlatform();
  const profileId = activeProfileId();
  const vaultId = platform.desktop ? mirrorScope() || profileId : profileId;
  // Desktop: the state is a file main keeps in user data; web: records of the profile's git database.
  if (platform.desktop && !platform.desktop.github) {
    throw new Error("This desktop app has no git backup (shell API 6 needed)");
  }
  const store = platform.desktop?.github
    ? createDesktopSyncStateStore(platform.desktop.github)
    : createSyncStateStore(openSyncRecordStore(profileStoreNames(profileId).gitSecretsDb));
  const conn = gitConnectionFor(platform, () => webGitConnectionDeps(profileId));
  connection = conn;
  syncStore = store;
  scopeId = vaultId;
  controller = createBackupController({
    vaultId,
    connection: conn,
    state: store,
    engine: (transport) => createWebSyncEngine({ vaultId, transport, state: store }),
    now: () => Date.now(),
    deviceLabel: platform.desktop ? "desktop" : "web",
    withLock: (fn) => withGitLock(vaultId, fn),
    syncBlocked: syncBlockedReason,
  });
  return controller;
}

/** Read access for the per-note repository history: the connection (its transport), the sync state store and the vault id. */
export function getGitAccess(): {
  connection: GitConnection;
  state: SyncStateStore;
  vaultId: string;
} {
  getBackup();
  return { connection: connection!, state: syncStore!, vaultId: scopeId };
}

/** The controller's view, re-rendering on change. The first call reads the stored state once. */
export function useBackupView(): BackupView {
  const c = getBackup();
  const [, bump] = useState(0);
  useEffect(() => {
    const off = c.subscribe(() => bump((n) => n + 1));
    if (c.getView().phase === "loading") void c.refresh().catch(() => undefined);
    bump((n) => n + 1);
    return off;
  }, [c]);
  return c.getView();
}
