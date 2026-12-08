// Browser-test builds only (VITE_E2E=1, installed by main.tsx): drives the remote-vault flow of remote-app.ts the way
// the "Connect to vault" screen does, so a test can join a server with an invite and use the vault through the remote
// backend. Nothing here exists in normal builds.
import { createNoteText, formatDateTime, ulid } from "@postapad/core";
import { joinServerVault, openRemoteVault, serverNeedsReload } from "./remote-app";
import type { RemoteBackend } from "./remote-backend";
import { pairedDevices } from "../share/devices-store";
import { listPeerVaults } from "./peer-vaults";
import { addServer, listRemoteVaults } from "./remote-vaults";

export interface RemoteTestHook {
  /** Adds a server address; true when the page must reload before it may contact it. */
  addServer(url: string): { result: string; reload: boolean };
  /** Redeems an invite; returns the vault ids this device is now a member of. */
  join(url: string, code: string, fingerprint: string, name: string): Promise<string[]>;
  /** Opens a joined vault through the remote backend (closing the one opened before). */
  open(vault: string): Promise<void>;
  /** The paired devices of this page (id and name). */
  paired(): Promise<{ deviceId: string; name: string }[]>;
  /** Finds / joins (with an invite code) the vaults of a paired home computer; returns the vault ids. */
  joinHome(deviceId: string, code: string, name: string): Promise<string[]>;
  /** Opens a vault of a paired home computer through the relay (closing the one opened before). */
  openHome(deviceId: string, vault: string): Promise<void>;
  /** Creates a note with this title and body in the open remote vault; returns its id. */
  create(title: string, body: string): Promise<string>;
  /** The stored text of a note in the open remote vault. */
  text(id: string): Promise<string>;
  /** Replaces a note's text in the open remote vault (with its current rev). */
  setText(id: string, text: string): Promise<void>;
  /** Ids of the notes in the open remote vault. */
  ids(): Promise<string[]>;
  /** Ids of the notes the remote vault reported changed by someone else since `open`. */
  external(): string[];
  close(): void;
}

let backend: RemoteBackend | null = null;
let stopWatch: (() => void) | null = null;
const externalIds: string[] = [];

function opened(): RemoteBackend {
  if (!backend) throw new Error("no remote vault is open");
  return backend;
}

function close(): void {
  stopWatch?.();
  stopWatch = null;
  void backend?.close();
  backend = null;
}

export function installRemoteTestHook(): void {
  const hook: RemoteTestHook = {
    addServer: (url) => {
      const r = addServer(url);
      return { result: r.result, reload: r.url !== null && serverNeedsReload(r.url) };
    },
    join: async (url, code, fingerprint, name) =>
      (await joinServerVault({ url, code, expectedFingerprint: fingerprint, name })).map(
        (r) => r.vault,
      ),
    open: async (vault) => {
      const record = listRemoteVaults().find((r) => r.vault === vault);
      if (!record) throw new Error("not a member of that vault");
      close();
      externalIds.length = 0;
      const b = await openRemoteVault(record);
      backend = b;
      stopWatch = b.watch((e) => {
        if (e.kind === "note" && e.origin === "external") externalIds.push(e.id);
      });
    },
    paired: async () =>
      (await pairedDevices().list()).map((p) => ({ deviceId: p.deviceId, name: p.name })),
    joinHome: async (deviceId, code, name) =>
      (await (await import("./peer-app")).joinHome({ deviceId, code, name })).map((r) => r.vault),
    openHome: async (deviceId, vault) => {
      const record = listPeerVaults().find((r) => r.deviceId === deviceId && r.vault === vault);
      if (!record) throw new Error("not a member of that vault");
      close();
      externalIds.length = 0;
      const b = await (await import("./peer-app")).openPeerVault(record);
      backend = b;
      stopWatch = b.watch((e) => {
        if (e.kind === "note" && e.origin === "external") externalIds.push(e.id);
      });
    },
    create: async (title, body) => {
      const id = ulid();
      const now = formatDateTime();
      const text = createNoteText({ id, created: now, updated: now }, `# ${title}\n\n${body}\n`);
      return (await opened().create(text)).id;
    },
    text: async (id) => (await opened().read(id)).text,
    setText: async (id, text) => {
      const b = opened();
      const { rev } = await b.read(id);
      await b.write(id, text, { expectedRev: rev });
    },
    ids: async () => (await opened().list()).map((n) => n.id),
    external: () => [...externalIds],
    close,
  };
  (globalThis as unknown as { __postapadRemoteTest: RemoteTestHook }).__postapadRemoteTest = hook;
}
