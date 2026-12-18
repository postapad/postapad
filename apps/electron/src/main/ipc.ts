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
import {
  CHANNELS,
  SHELL_API,
  type DesktopBoot,
  type DesktopInfo,
  type DesktopOs,
  type DesktopNetAnswer,
  type DesktopNetRequest,
  type DesktopPluginDownload,
  type RemoteAccessConfig,
  type RemoteAccessState,
  type RemoteAdminMethod,
  type RemoteAdminReply,
  type RemotePeerCall,
  type SaveFileResult,
  checkRemotePeerCall,
  isRemoteAccessConfig,
  type WebLayerState,
} from "@postapad/core";
import type { BackendBoundary } from "./boundary";
import type { GithubGateway } from "./github/gateway";
import { validateSyncStateCall, type GitSyncStateService } from "./github/state-store";
import { validateConnectRequest, validateRequestCall } from "./github/ops";
import type { Logger } from "./log";
import type { PageDialogs } from "./page-dialogs";
import { frameKeyOf, validateNetOrigins, validateNetRequest, type PluginNet } from "./plugins";
import { registerAiIpc, type AgyService } from "./ai/ipc";
import type { AiFetch } from "./ai/proxy";
import type { KeyRegistry } from "./ai/keys";
import { registerWindowIpc } from "./window-ipc";
import { checkAdminCall } from "./sidecar/remote-access";
import type { Updater } from "./update/checker";
import { TOKEN_RE } from "./web-layer/coordinator";
import { isReleaseId } from "./web-layer/manifest";
import {
  bootDecision,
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
  /** Version of the web layer served now. */
  webVersion(): string;
  updater: Updater;
  /** AI provider keys (OS keychain) and the fetch the AI proxy uses. */
  aiKeys: KeyRegistry;
  aiFetch: AiFetch;
  /** The window that opened window `id` (a popup), or null for a window main created itself. */
  openerOf(id: number): number | null;
  /** The Antigravity CLI runner and executable choice. */
  aiAgy: AgyService;
  /** GitHub connection of the current vault; holds the token, which never crosses IPC. */
  github: GithubGateway;
  /** Sync state of the current vault (a JSON file in user data). */
  syncState: GitSyncStateService;
  webLayer: WebLayerIpc;
  /** A page subscribed to opened files (window id). */
  filesReady(windowId: number): void;
  /** Main's messages as in-app modals: pages announce they listen and send the answers. */
  dialogs: Pick<PageDialogs, "ready" | "answer">;
  /** Plugin support: the main window's network grants and package downloads (asks the user first). */
  plugins: {
    net: PluginNet;
    /** Asks the user in an OS dialog about one origin the page wants granted now; true for yes. */
    askNet(windowId: number, req: DesktopNetRequest): Promise<boolean>;
    download(windowId: number, url: unknown): Promise<DesktopPluginDownload>;
  };
  /** The open vault's embedded server (`sidecar/remote-access.ts`). */
  remoteAccess: {
    state(): Promise<RemoteAccessState>;
    start(config: RemoteAccessConfig): Promise<RemoteAccessState>;
    stop(): Promise<RemoteAccessState>;
    admin(method: RemoteAdminMethod, params: Record<string, unknown>): Promise<RemoteAdminReply>;
    peer(call: RemotePeerCall): Promise<RemoteAdminReply>;
  };
}

/** What the web-layer channels reach in main (the updater, the reload coordinator and the boot watchdog). */
export interface WebLayerIpc {
  state(): WebLayerState;
  download(): Promise<void>;
  cancel(): Promise<void>;
  apply(): Promise<void>;
  applyAnyway(): void;
  prepared(windowId: number, token: string): void;
  booted(windowId: number, id: string | null): void;
  bootFailed(windowId: number, id: string | null): void;
}

const SAVE_FILTERS: Record<string, { name: string; extensions: string[] }> = {
  zip: { name: "ZIP archive", extensions: ["zip"] },
  md: { name: "Markdown", extensions: ["md"] },
  pdf: { name: "PDF", extensions: ["pdf"] },
  json: { name: "JSON", extensions: ["json"] },
  tex: { name: "LaTeX", extensions: ["tex"] },
  // A bundle is named `x.zip.age`; the filter matches the last extension, so the double extension is kept as typed.
  age: { name: "Encrypted share bundle", extensions: ["age"] },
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
  /** Exactly one argument (a page cannot smuggle extra values past a check of the first). */
  const oneArg = (channel: string, args: unknown[]): unknown =>
    args.length === 1 ? args[0] : reject(channel, "one-argument");

  ipcMain.on(CHANNELS.boot, (e, ...args: unknown[]) => {
    const frame = e.senderFrame;
    const decision =
      frame === null
        ? "reject"
        : bootDecision({
            senderUrl: frame.url,
            isTopFrame: frame === e.sender.mainFrame,
            knownWindow: windows.has(e.sender.id),
            argCount: args.length,
          });
    if (decision === "reject") log.error("ipc-rejected", { channel: CHANNELS.boot });
    const ok = decision === "accept";
    // The preload sends this once per document, before any page script: it marks the page load for the AI origin
    // declaration (in the page's own ordered message stream, unlike the navigation events). Top frame only.
    if (e.senderFrame !== null && e.senderFrame === e.sender.mainFrame) {
      ai.pageStarted(e, ok);
      // Likewise for the plugin network declaration: a refused boot leaves nothing to declare into.
      deps.plugins.net.pageStarted(e.sender.id, ok ? frameKeyOf(e.senderFrame) : null);
    }
    const reply: DesktopBoot | null = ok ? { shellApi: SHELL_API, os: currentOs() } : null;
    e.returnValue = reply;
  });

  handle(CHANNELS.info, (_e, ...args): DesktopInfo => {
    noArgs(CHANNELS.info, args);
    return {
      shell: app.getVersion(),
      web: deps.webVersion(),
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
  handle(CHANNELS.vaultDefault, (e, ...a) => {
    noArgs(CHANNELS.vaultDefault, a);
    return boundary.vault.openDefault(e.sender.id);
  });
  handle(CHANNELS.vaultOpen, (e, ...a) => {
    const v = validateVaultId(oneArg(CHANNELS.vaultOpen, a));
    return v === null
      ? reject(CHANNELS.vaultOpen, "vault-id")
      : boundary.vault.open(v, e.sender.id);
  });
  handle(CHANNELS.vaultForget, (_e, ...a) => {
    const v = validateVaultId(oneArg(CHANNELS.vaultForget, a));
    return v === null ? reject(CHANNELS.vaultForget, "vault-id") : boundary.vault.forget(v);
  });
  handle(CHANNELS.vaultReveal, (_e, ...a) => {
    if (a.length === 0) return boundary.vault.reveal(undefined);
    const v = validateUlid(oneArg(CHANNELS.vaultReveal, a));
    return v === null ? reject(CHANNELS.vaultReveal, "note-id") : boundary.vault.reveal(v);
  });

  const listen = (channel: string, fn: (e: IpcMainEvent, ...args: unknown[]) => void): void => {
    ipcMain.on(channel, (e, ...args: unknown[]) => {
      if (trusted(e, channel)) fn(e, ...args);
    });
  };
  const ai = registerAiIpc({
    handle,
    listen,
    reject,
    oneArg,
    keys: deps.aiKeys,
    fetch: deps.aiFetch,
    agy: deps.aiAgy,
    log,
    openerOf: deps.openerOf,
  });
  registerWindowIpc({ platform: process.platform, handle, reject, oneArg });

  handle(CHANNELS.scOpen, (e, ...a) => {
    noArgs(CHANNELS.scOpen, a);
    return boundary.open(e.sender.id);
  });
  handle(CHANNELS.scClose, (e, ...a) => {
    noArgs(CHANNELS.scClose, a);
    return boundary.close(e.sender.id);
  });
  ipcMain.on(CHANNELS.scReq, (e, ...args: unknown[]) => {
    if (!trusted(e, CHANNELS.scReq)) return;
    const req = args[0];
    const env = args.length === 1 ? validateRequestEnvelope(req) : null;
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

  ipcMain.on(CHANNELS.scCancel, (e, ...args: unknown[]) => {
    if (!trusted(e, CHANNELS.scCancel)) return;
    const id = args[0];
    if (args.length !== 1 || typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) {
      log.error("ipc-invalid", { channel: CHANNELS.scCancel, rule: "id" });
      return;
    }
    boundary.cancel(e.sender.id, id);
  });

  ipcMain.on(CHANNELS.filesReady, (e, ...args: unknown[]) => {
    if (!trusted(e, CHANNELS.filesReady)) return;
    if (args.length > 0) {
      log.error("ipc-invalid", { channel: CHANNELS.filesReady, rule: "no-arguments" });
      return;
    }
    deps.filesReady(e.sender.id);
  });

  handle(CHANNELS.openExternal, async (_e, ...a) => {
    const ok = validateOpenExternal(oneArg(CHANNELS.openExternal, a));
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

  handle(CHANNELS.saveFile, async (e, ...a): Promise<SaveFileResult> => {
    const v = validateSaveFile(oneArg(CHANNELS.saveFile, a));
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

  // Git backup through GitHub: main holds the token and makes the call; the page names an allowlisted operation.
  handle(CHANNELS.githubStatus, (_e, ...a) => {
    noArgs(CHANNELS.githubStatus, a);
    return deps.github.status();
  });
  handle(CHANNELS.githubConnect, (_e, ...a) => {
    const v = validateConnectRequest(oneArg(CHANNELS.githubConnect, a));
    return v === null ? reject(CHANNELS.githubConnect, "connect-args") : deps.github.connect(v);
  });
  handle(CHANNELS.githubDisconnect, (_e, ...a) => {
    noArgs(CHANNELS.githubDisconnect, a);
    return deps.github.disconnect();
  });
  handle(CHANNELS.githubRequest, (_e, ...a) => {
    const v = validateRequestCall(oneArg(CHANNELS.githubRequest, a));
    return v === null
      ? reject(CHANNELS.githubRequest, "request-call")
      : deps.github.request(v.op, v.args);
  });

  handle(CHANNELS.githubSyncState, (_e, ...a) => {
    const v = validateSyncStateCall(oneArg(CHANNELS.githubSyncState, a));
    return v === null
      ? reject(CHANNELS.githubSyncState, "sync-state-call")
      : deps.syncState.call(v.op, v.arg);
  });

  // Plugins: only the main window runs plugins, so only its page declares network grants and downloads packages.
  const isMainWindow = (id: number): boolean => deps.openerOf(id) === null;
  handle(CHANNELS.pluginsDeclareNet, (e, ...a) => {
    const origins = validateNetOrigins(oneArg(CHANNELS.pluginsDeclareNet, a));
    if (origins === null) return reject(CHANNELS.pluginsDeclareNet, "origins");
    const res = deps.plugins.net.declare(
      e.sender.id,
      frameKeyOf(e.senderFrame),
      isMainWindow(e.sender.id),
      origins,
    );
    if (res === "ok") return;
    if (res === "invalid") return reject(CHANNELS.pluginsDeclareNet, "origins");
    // Not malformed: a second declaration, a page that has not booted, or another window. Nothing changes.
    log.error("plugins-declare-refused", { rule: res });
    throw new Error(res);
  });
  // A grant after the page loaded: main asks the user itself (an OS dialog), and only then widens its own filter.
  const askingNet = new Set<number>();
  handle(CHANNELS.pluginsRequestNet, async (e, ...a): Promise<DesktopNetAnswer> => {
    const req = validateNetRequest(oneArg(CHANNELS.pluginsRequestNet, a));
    if (req === null) return reject(CHANNELS.pluginsRequestNet, "request");
    const id = e.sender.id;
    const frame = frameKeyOf(e.senderFrame);
    if (!isMainWindow(id)) {
      log.error("plugins-request-net-refused", { rule: "not-main-window" });
      throw new Error("not-main-window");
    }
    if (askingNet.has(id)) return "busy";
    // Nothing is shown for a page that has not declared (or a frame that is not the declaring one).
    const can = deps.plugins.net.canGrant(id, frame, isMainWindow(id));
    if (!can.ok) {
      log.error("plugins-request-net-refused", { rule: can.rule });
      throw new Error(can.rule);
    }
    askingNet.add(id);
    try {
      if (!(await deps.plugins.askNet(id, req))) return "denied";
      // The page may have reloaded while the dialog was open: the grant then belongs to no page and is refused.
      const res = deps.plugins.net.grant(id, frame, isMainWindow(id), req.origin, can.page);
      if (res !== "ok") {
        log.error("plugins-request-net-refused", { rule: res });
        throw new Error(res);
      }
      log.info("plugin-net-granted", { kind: req.kind });
      return "granted";
    } finally {
      askingNet.delete(id);
    }
  });
  handle(CHANNELS.pluginsNarrowNet, (e, ...a) => {
    const origins = validateNetOrigins(oneArg(CHANNELS.pluginsNarrowNet, a));
    if (origins === null) return reject(CHANNELS.pluginsNarrowNet, "origins");
    const res = deps.plugins.net.narrow(
      e.sender.id,
      frameKeyOf(e.senderFrame),
      isMainWindow(e.sender.id),
      origins,
    );
    if (res === "ok") return;
    if (res === "invalid") return reject(CHANNELS.pluginsNarrowNet, "origins");
    log.error("plugins-narrow-net-refused", { rule: res });
    throw new Error(res);
  });
  const downloading = new Set<number>();
  handle(CHANNELS.pluginsDownload, async (e, ...a): Promise<DesktopPluginDownload> => {
    const url = oneArg(CHANNELS.pluginsDownload, a);
    if (typeof url !== "string") return reject(CHANNELS.pluginsDownload, "url");
    const id = e.sender.id;
    if (!isMainWindow(id)) {
      log.error("plugins-download-refused", { rule: "not-main-window" });
      throw new Error("not-main-window");
    }
    if (downloading.has(id)) return { ok: false, error: "busy" };
    downloading.add(id);
    try {
      const res = await deps.plugins.download(id, url);
      log.info("plugin-download", res.ok ? { bytes: res.bytes.byteLength } : { error: res.error });
      return res;
    } finally {
      downloading.delete(id);
    }
  });

  // Remote access: only the main window's page turns the embedded server on or off and manages who may join. The page
  // names a bind choice and a port; main picks the address and asks before listening beyond this computer.
  const mainOnly = (channel: string, id: number): void => {
    if (!isMainWindow(id)) {
      log.error("remote-access-refused", { channel, rule: "not-main-window" });
      throw new Error("not-main-window");
    }
  };
  handle(CHANNELS.remoteState, (e, ...a) => {
    noArgs(CHANNELS.remoteState, a);
    mainOnly(CHANNELS.remoteState, e.sender.id);
    return deps.remoteAccess.state();
  });
  handle(CHANNELS.remoteStart, (e, ...a) => {
    const config = oneArg(CHANNELS.remoteStart, a);
    if (!isRemoteAccessConfig(config)) return reject(CHANNELS.remoteStart, "config");
    mainOnly(CHANNELS.remoteStart, e.sender.id);
    return deps.remoteAccess.start({ bind: config.bind, port: config.port });
  });
  handle(CHANNELS.remoteStop, (e, ...a) => {
    noArgs(CHANNELS.remoteStop, a);
    mainOnly(CHANNELS.remoteStop, e.sender.id);
    return deps.remoteAccess.stop();
  });
  handle(CHANNELS.remoteAdmin, (e, ...a) => {
    const call = checkAdminCall(oneArg(CHANNELS.remoteAdmin, a));
    if (call === null) return reject(CHANNELS.remoteAdmin, "admin-call");
    mainOnly(CHANNELS.remoteAdmin, e.sender.id);
    return deps.remoteAccess.admin(call.method, call.params);
  });
  handle(CHANNELS.remotePeer, (e, ...a) => {
    const call = checkRemotePeerCall(oneArg(CHANNELS.remotePeer, a));
    if (call === null) return reject(CHANNELS.remotePeer, "peer-call");
    mainOnly(CHANNELS.remotePeer, e.sender.id);
    return deps.remoteAccess.peer(call);
  });

  // Installer (and, inside `check`, web-layer) updates: a check only on request, "download" opens the Release page, no in-app install.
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

  // Web-layer updates. The page reports its flush and boot through one-way sends: a malformed one is logged and dropped.
  handle(CHANNELS.webState, (_e, ...a) => {
    noArgs(CHANNELS.webState, a);
    return deps.webLayer.state();
  });
  handle(CHANNELS.webDownload, (_e, ...a) => {
    noArgs(CHANNELS.webDownload, a);
    return deps.webLayer.download();
  });
  handle(CHANNELS.webCancel, (_e, ...a) => {
    noArgs(CHANNELS.webCancel, a);
    return deps.webLayer.cancel();
  });
  handle(CHANNELS.webApply, (_e, ...a) => {
    noArgs(CHANNELS.webApply, a);
    return deps.webLayer.apply();
  });
  handle(CHANNELS.webApplyAnyway, (_e, ...a) => {
    noArgs(CHANNELS.webApplyAnyway, a);
    deps.webLayer.applyAnyway();
  });
  const send = <T>(
    channel: string,
    validate: (args: unknown[]) => { ok: true; value: T } | { ok: false; rule: string },
    fn: (windowId: number, value: T) => void,
  ): void => {
    ipcMain.on(channel, (e, ...args: unknown[]) => {
      if (!trusted(e, channel)) return;
      const v = validate(args);
      if (!v.ok) {
        log.error("ipc-invalid", { channel, rule: v.rule });
        return;
      }
      fn(e.sender.id, v.value);
    });
  };
  const layerIdArg = (args: unknown[]) => {
    const id = args[0];
    return args.length === 1 && (id === null || isReleaseId(id))
      ? { ok: true as const, value: id }
      : { ok: false as const, rule: "layer-id" };
  };
  send(
    CHANNELS.webPrepared,
    (args) => {
      const token = args[0];
      return args.length === 1 && typeof token === "string" && TOKEN_RE.test(token)
        ? { ok: true, value: token }
        : { ok: false, rule: "token" };
    },
    (windowId, token) => {
      deps.webLayer.prepared(windowId, token);
    },
  );
  send(CHANNELS.webBooted, layerIdArg, (windowId, id) => {
    deps.webLayer.booted(windowId, id);
  });
  send(CHANNELS.webBootFailed, layerIdArg, (windowId, id) => {
    deps.webLayer.bootFailed(windowId, id);
  });
  send(
    CHANNELS.dialogReady,
    (args) => (args.length === 0 ? { ok: true, value: null } : { ok: false, rule: "no-arguments" }),
    (windowId) => {
      deps.dialogs.ready(windowId);
    },
  );
  send(
    CHANNELS.dialogAnswer,
    (args) => {
      const [id, index] = args;
      return args.length === 2 && Number.isSafeInteger(id) && Number.isSafeInteger(index)
        ? { ok: true, value: { id: id as number, index: index as number } }
        : { ok: false, rule: "answer" };
    },
    (windowId, a) => {
      // Only a question open in this sender's window can be answered.
      if (!deps.dialogs.answer(windowId, a.id, a.index)) {
        log.error("ipc-invalid", { channel: CHANNELS.dialogAnswer, rule: "no-such-question" });
      }
    },
  );
}
