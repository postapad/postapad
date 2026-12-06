// IPC handlers. Every handler checks the sender first, then the arguments (explicit checks, no casts).
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  shell,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from "electron";
import { randomBytes } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CHANNELS, SHELL_API, type DesktopInfo, type DesktopOs } from "@postapad/core";
import type { BackendBoundary } from "./boundary";
import type { Logger } from "./log";
import { registerWindowIpc } from "./window-ipc";
import type { Updater } from "./update/checker";
import {
  isTrustedSender,
  validateOpenExternal,
  validateRequestEnvelope,
  validateSaveFile,
  validateUlid,
  validateVaultId,
} from "./policy";

export function currentOs(): DesktopOs {
  if (process.platform === "win32") return "windows";
  if (process.platform === "darwin") return "macos";
  return "linux";
}

export interface IpcDeps {
  log: Logger;
  boundary: BackendBoundary;
  /** Windows main created, by webContents id. */
  windows: ReadonlyMap<number, BrowserWindow>;
  webVersion: string;
  updater: Updater;
  /** A page subscribed to opened files (window id). */
  filesReady(windowId: number): void;
}

const SAVE_FILTERS: Record<string, { name: string; extensions: string[] }> = {
  zip: { name: "ZIP archive", extensions: ["zip"] },
  md: { name: "Markdown", extensions: ["md"] },
  pdf: { name: "PDF", extensions: ["pdf"] },
  json: { name: "JSON", extensions: ["json"] },
};

export function registerIpc(deps: IpcDeps): void {
  const { log, boundary, windows } = deps;

  const trusted = (
    e: IpcMainEvent | IpcMainInvokeEvent,
    channel: string,
    urlMayBePending = false,
  ): boolean => {
    const frame = e.senderFrame;
    const ok =
      frame !== null &&
      isTrustedSender({
        // The preload runs before the first commit, when the frame URL is still empty: only the constants
        // handler of the boot call accepts that.
        senderUrl: urlMayBePending && frame.url === "" ? "app://postapad/" : frame.url,
        isTopFrame: frame === e.sender.mainFrame,
        knownWindow: windows.has(e.sender.id),
      });
    if (!ok) log.error("ipc-rejected", { channel });
    return ok;
  };
  const reject = (channel: string, rule: string): never => {
    log.error("ipc-invalid", { channel, rule });
    throw new Error(`invalid-argument:${rule}`);
  };
  const handle = (
    channel: string,
    fn: (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
  ): void => {
    ipcMain.handle(channel, (e, ...args: unknown[]) => {
      if (!trusted(e, channel)) throw new Error("rejected");
      return fn(e, ...args);
    });
  };
  const noArgs = (channel: string, args: unknown[]): void => {
    if (args.length > 0) reject(channel, "no-arguments");
  };

  ipcMain.on(CHANNELS.boot, (e) => {
    e.returnValue = trusted(e, CHANNELS.boot, true)
      ? { shellApi: SHELL_API, os: currentOs() }
      : null;
  });

  handle(CHANNELS.info, (_e, ...args): DesktopInfo => {
    noArgs(CHANNELS.info, args);
    return {
      shell: app.getVersion(),
      web: deps.webVersion,
      sidecar: boundary.sidecarInfo()?.version ?? null,
      sidecarApi: boundary.sidecarInfo()?.api ?? null,
      electron: process.versions.electron,
      os: currentOs(),
      arch: process.arch,
    };
  });

  handle(CHANNELS.vaultCurrent, (_e, ...a) => {
    noArgs(CHANNELS.vaultCurrent, a);
    return boundary.vault.current();
  });
  handle(CHANNELS.vaultRecent, (_e, ...a) => {
    noArgs(CHANNELS.vaultRecent, a);
    return boundary.vault.recent();
  });
  handle(CHANNELS.vaultChoose, (e, ...a) => {
    noArgs(CHANNELS.vaultChoose, a);
    return boundary.vault.choose(e.sender.id);
  });
  handle(CHANNELS.vaultDefault, (_e, ...a) => {
    noArgs(CHANNELS.vaultDefault, a);
    return boundary.vault.openDefault();
  });
  handle(CHANNELS.vaultOpen, (_e, id) => {
    const v = validateVaultId(id);
    return v === null ? reject(CHANNELS.vaultOpen, "vault-id") : boundary.vault.open(v);
  });
  handle(CHANNELS.vaultForget, (_e, id) => {
    const v = validateVaultId(id);
    return v === null ? reject(CHANNELS.vaultForget, "vault-id") : boundary.vault.forget(v);
  });
  handle(CHANNELS.vaultReveal, (_e, id) => {
    if (id === undefined) return boundary.vault.reveal(undefined);
    const v = validateUlid(id);
    return v === null ? reject(CHANNELS.vaultReveal, "note-id") : boundary.vault.reveal(v);
  });

  registerWindowIpc({ platform: process.platform, handle, reject });

  handle(CHANNELS.scOpen, (e, ...a) => {
    noArgs(CHANNELS.scOpen, a);
    return boundary.open(e.sender.id);
  });
  handle(CHANNELS.scClose, (e, ...a) => {
    noArgs(CHANNELS.scClose, a);
    return boundary.close(e.sender.id);
  });
  ipcMain.on(CHANNELS.scReq, (e, req: unknown) => {
    if (!trusted(e, CHANNELS.scReq)) return;
    const env = validateRequestEnvelope(req);
    if (env === null) {
      log.error("ipc-invalid", { channel: CHANNELS.scReq, rule: "envelope" });
      const id =
        typeof req === "object" && req !== null && "id" in req ? (req as { id: unknown }).id : 0;
      e.sender.send(CHANNELS.scFrame, {
        t: "res",
        id: typeof id === "number" ? id : 0,
        ok: false,
        error: { code: "bad-request" },
      });
      return;
    }
    boundary.request(e.sender.id, env);
  });

  ipcMain.on(CHANNELS.scCancel, (e, id: unknown) => {
    if (!trusted(e, CHANNELS.scCancel)) return;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) {
      log.error("ipc-invalid", { channel: CHANNELS.scCancel, rule: "id" });
      return;
    }
    boundary.cancel(e.sender.id, id);
  });

  ipcMain.on(CHANNELS.filesReady, (e) => {
    if (trusted(e, CHANNELS.filesReady)) deps.filesReady(e.sender.id);
  });

  handle(CHANNELS.openExternal, async (_e, url) => {
    const ok = validateOpenExternal(url);
    if (ok === null) {
      log.error("open-external-refused", {});
      return false;
    }
    try {
      await shell.openExternal(ok);
      return true;
    } catch {
      return false;
    }
  });

  handle(CHANNELS.saveFile, async (e, opts) => {
    const v = validateSaveFile(opts);
    if (v === null) return reject(CHANNELS.saveFile, "save-args");
    const win = BrowserWindow.fromWebContents(e.sender);
    const options = {
      defaultPath: join(app.getPath("documents"), v.suggestedName),
      filters: [SAVE_FILTERS[v.kind] ?? { name: "All", extensions: ["*"] }],
    };
    const res = win
      ? await dialog.showSaveDialog(win, options)
      : await dialog.showSaveDialog(options);
    if (res.canceled || !res.filePath) return "cancelled";
    const tmp = join(dirname(res.filePath), `.postapad-${randomBytes(6).toString("hex")}.tmp`);
    writeFileSync(tmp, v.bytes);
    renameSync(tmp, res.filePath);
    log.info("file-saved", { kind: v.kind, bytes: v.bytes.byteLength });
    return "saved";
  });

  // Installer updates: a check only on request, "download" opens the Release page, no in-app install.
  handle(CHANNELS.updateCheck, async (_e, ...a) => {
    noArgs(CHANNELS.updateCheck, a);
    await deps.updater.check();
  });
  handle(CHANNELS.updateDownload, (_e, ...a) => {
    noArgs(CHANNELS.updateDownload, a);
    return deps.updater.download();
  });
  handle(CHANNELS.updateInstall, (_e, ...a) => {
    noArgs(CHANNELS.updateInstall, a);
    log.info("update-install-unsupported", {});
    throw new Error("unsupported");
  });
}
