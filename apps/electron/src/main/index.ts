// Electron main process entry: identity, single instance, the privileged app:// origin, guards, windows.
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  nativeImage,
  nativeTheme,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  type BrowserWindowConstructorOptions,
  type WebContents,
} from "electron";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createBoundary } from "./boundary";
import { openedFiles } from "./open-files";
import { sidecarBinaryPath } from "./sidecar/binary";
import { minimalEnv } from "./sidecar/host";
import { RemoteAccess } from "./sidecar/remote-access";
import { remoteQuestion } from "./sidecar/remote-question";
import { registerIpc } from "./ipc";
import { createPageDialogs, type Question } from "./page-dialogs";
import { createKeyRegistry } from "./ai/keys";
import { agyProviderEnabled, createAgyService } from "./ai/agy-service";
import { AGY_CHECKED_VERSION, sweepRunDirs } from "./ai/agy";
import { createUpdater, DEFAULT_FALLBACK_URL, DEFAULT_FEED_URL } from "./update/checker";
import { consoleRecord, createConsoleLimiter, fromMainFrame } from "./console-forward";
import { createLogger } from "./log";
import { createGithubGateway, githubRestTransport } from "./github/gateway";
import { loopbackApiOrigin, withDevOrigin } from "./github/dev-origin";
import { createGitTokenStore } from "./github/token-store";
import { readJsonFile, removeFiles, writeJsonDurable } from "./github/atomic-write";
import { createGitSyncStateService } from "./github/state-store";
import {
  decideWindowOpen,
  isDownloadAllowed,
  isFrameNavigationAllowed,
  isNavigationAllowed,
  isPermissionAllowed,
  requestFrameOf,
  schemeOf,
  shouldCancelRequest,
} from "./policy";
import { isAppOrigin, serveLayered } from "./routing";
import {
  createPluginNet,
  downloadPackage,
  downloadQuestion,
  frameKeyOf,
  frameParentKeyOf,
  netQuestion,
  startUrl,
  type PluginNet,
} from "./plugins";
import { shellCspDigestInput } from "../../../web/csp";
import { createReloadCoordinator, type ReloadCoordinator } from "./web-layer/coordinator";
import { DEFAULT_WEB_FEED } from "./web-layer/download";
import { trustedKeys } from "./web-layer/keys";
import { embeddedSource, type EmbeddedSource } from "./web-layer/source";
import { createWebStore, CorruptBlobError } from "./web-layer/store";
import { createWebLayerUpdater } from "./web-layer/updater";
import { bootTimeoutMs, createWatchdog, type Watchdog } from "./web-layer/watchdog";
import {
  DEFAULT_SIZE,
  MIN_HEIGHT,
  MIN_WIDTH,
  readJson,
  sanitizeSize,
  sanitizeWindowState,
  writeJsonAtomic,
} from "./window-state";
import { PANE_WINDOW_MIN, frameOptions, noteWindowBounds } from "./window-features";
import { CHANNELS, SHELL_API, type OpenedFile } from "@postapad/core";
import type { ForbiddenContext } from "./vault/folder-check";

// 1. Identity: permanent once released.
app.setName("Postapad");
if (process.platform === "win32") app.setAppUserModelId("dev.isaack.postapad");
const testUserData = !app.isPackaged ? process.env.POSTAPAD_USER_DATA : undefined;
// Unpackaged e2e runs only: answer the "open this folder as the vault?" question ("ok" or "cancel") without the
// OS dialog, which a test cannot click, and record each question in userData/test-confirm.jsonl.
const testConfirm = !app.isPackaged ? process.env.POSTAPAD_TEST_CONFIRM : undefined;
app.setPath(
  "userData",
  testUserData ? resolve(testUserData) : join(app.getPath("appData"), "Postapad"),
);

// 2. Single instance.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  start();
}

function start(): void {
  // 3. Every renderer sandboxed.
  app.enableSandbox();
  // 4. The app scheme: standard + secure, no service workers, no CSP bypass.
  protocol.registerSchemesAsPrivileged([
    {
      scheme: "app",
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        codeCache: true,
      },
    },
  ]);

  const userData = app.getPath("userData");
  const log = createLogger(join(userData, "logs"), homedir());
  log.info("start", { version: app.getVersion(), electron: process.versions.electron });

  const webRoot = resolveWebRoot();
  // Web-layer switching (set up when the app is ready): flush handshake and boot watchdog, fed by window events.
  let coordinator: ReloadCoordinator | null = null;
  let watchdog: Watchdog | null = null;
  let layerReady: Promise<void> = Promise.resolve();

  let mainWindow: BrowserWindow | null = null;
  const windows = new Map<number, BrowserWindow>();
  // The origins the main window's page declared for its plugins (the request filter admits exactly those).
  const pluginNet = createPluginNet();
  const parentOf = (windowId: number | null): BrowserWindow | undefined => {
    const w = windowId === null ? mainWindow : windows.get(windowId);
    return w && !w.isDestroyed() ? w : undefined;
  };
  // Main's notices (an error, the storage engine stopping) appear as in-app modals in the window they are about;
  // the OS dialog is only the fallback for a window whose page cannot show them (the start-up screen, an older
  // web layer). A question whose answer grants something (the folder question) never goes to the page: the
  // renderer is untrusted and could answer it itself, so it is always an OS dialog (`nativeBox`).
  const pageDialogs = createPageDialogs((windowId, q) => {
    const w = windows.get(windowId);
    if (w && !w.isDestroyed()) w.webContents.send(CHANNELS.dialogAsk, q);
  });
  const notice = async (windowId: number | null, q: Question): Promise<number> => {
    const parent = parentOf(windowId);
    const asked = parent ? pageDialogs.ask(parent.webContents.id, q) : null;
    if (asked && parent) {
      // A notice in a window in the background: the taskbar entry flashes until the window is focused.
      if (!parent.isFocused()) parent.flashFrame(true);
      return asked;
    }
    return nativeBox(windowId, q);
  };
  const nativeBox = async (windowId: number | null, q: Question): Promise<number> => {
    const parent = parentOf(windowId);
    // An automated run never waits on an OS message box nobody can press: it is logged (the test fails on what
    // follows) and answered with the safe button.
    if (testUserData) {
      log.error("native-dialog-in-test", { type: q.type });
      return q.cancelId;
    }
    const options = {
      type: q.type,
      title: "Postapad",
      message: q.message,
      detail: q.detail,
      buttons: [...q.buttons],
      defaultId: q.defaultId,
      cancelId: q.cancelId,
      noLink: true,
    };
    const res = parent
      ? await dialog.showMessageBox(parent, options)
      : await dialog.showMessageBox(options);
    return res.response;
  };
  // The open vault's embedded server; created after the boundary (it serves through it).
  let remoteAccess: RemoteAccess | null = null;
  const binary = sidecarBinary();
  const gitTokens = createGitTokenStore({
    safe: safeStorage,
    read: () => readJson(join(userData, "git-auth.json")),
    write: (value) => writeJsonAtomic(join(userData, "git-auth.json"), value),
  });
  const gitStateFile = (id: string, part: "state" | "base"): string =>
    join(userData, "git-state", part === "base" ? `${id}.base.json` : `${id}.json`);
  const gitState = createGitSyncStateService({
    files: {
      read: (id, part) => readJsonFile(gitStateFile(id, part)),
      write: (id, part, value) => writeJsonDurable(gitStateFile(id, part), value),
      remove: async (id) => {
        await removeFiles(gitStateFile(id, "state"), gitStateFile(id, "base"));
      },
    },
    currentVaultId: async () => (await boundary.vault.current())?.id ?? null,
  });
  const boundary = createBoundary({
    log,
    // Forgetting a vault also drops the GitHub token and the sync state stored for it.
    onVaultForgotten: (vaultId) => {
      gitTokens.forget(vaultId);
      void gitState.forget(vaultId).catch(() => undefined);
    },
    vaultsFile: join(userData, "vaults.json"),
    documentsDir: app.getPath("documents"),
    forbidden: forbiddenContext(userData),
    // Read when a question is shown (the locale is known only after `ready`).
    lang: () => (app.getLocale().toLowerCase().startsWith("ko") ? "ko" : "en"),
    host: {
      bin: binary,
      cwd: app.isPackaged ? process.resourcesPath : dirname(binary),
      env: minimalEnv(process.env, process.platform),
      // Device-local scan cache, outside every vault; each test run has its own userData.
      cacheDir: join(userData, "vault-cache"),
    },
    ports: {
      frame: (windowId, frame) => {
        const w = windows.get(windowId);
        if (w && !w.isDestroyed()) w.webContents.send(CHANNELS.scFrame, frame);
      },
      chooseFolder: async (windowId) => {
        const parent = parentOf(windowId);
        const options = {
          properties: ["openDirectory" as const, "createDirectory" as const],
          defaultPath: app.getPath("documents"),
        };
        const res = parent
          ? await dialog.showOpenDialog(parent, options)
          : await dialog.showOpenDialog(options);
        return res.canceled ? null : (res.filePaths[0] ?? null);
      },
      showError: (windowId, message) => {
        void notice(windowId, {
          type: "error",
          message,
          detail: "",
          buttons: ["OK"],
          defaultId: 0,
          cancelId: 0,
        });
      },
      confirm: async (windowId, prompt) => {
        if (testConfirm === "ok" || testConfirm === "cancel") {
          appendFileSync(
            join(userData, "test-confirm.jsonl"),
            JSON.stringify({ type: prompt.type, canOpen: prompt.ok !== null }) + "\n",
          );
          return prompt.ok !== null && testConfirm === "ok";
        }
        const buttons = prompt.ok === null ? [prompt.cancel] : [prompt.ok, prompt.cancel];
        const cancelId = buttons.length - 1;
        // Always the OS dialog (see `notice`): its text names folders, and its yes opens one.
        const response = await nativeBox(windowId, {
          type: prompt.type,
          message: prompt.message,
          detail: prompt.detail,
          buttons,
          cancelId,
          defaultId: prompt.defaultCancel ? cancelId : 0,
        });
        return prompt.ok !== null && response === 0;
      },
      showItemInFolder: (path) => {
        shell.showItemInFolder(path);
      },
      openPath: async (path) => {
        await shell.openPath(path);
      },
      vaultChanged: (ref) => {
        // A vault the user had opened to other devices listens again, as it was confirmed.
        if (ref !== null) void remoteAccess?.vaultOpened();
        for (const w of windows.values()) {
          // A window still showing the start-up screen loads the app itself once the vault is open.
          if (w.isDestroyed() || !isAppOrigin(w.webContents.getURL())) continue;
          w.webContents.send(CHANNELS.vaultChanged, ref);
          w.webContents.reload();
        }
      },
      opening: (done, total) => {
        for (const w of windows.values()) {
          if (w.isDestroyed()) continue;
          w.webContents.send(CHANNELS.vaultOpening, { done, total });
          // The start-up page is static and has no script of its own: main updates it. Its elements may not be
          // parsed yet (the URL is set as soon as the load starts); such an update is skipped, the next one lands.
          if (w.webContents.getURL().startsWith("data:")) {
            const text = `${app.getLocale().startsWith("ko") ? "저장소 색인 중…" : "Indexing vault…"} ${done} / ${total}`;
            void w.webContents
              .executeJavaScript(
                `{const p=document.getElementById("p"),t=document.getElementById("t");if(p&&t){p.hidden=false;p.max=${Number(total)};p.value=${Number(done)};t.textContent=${JSON.stringify(text)}}}`,
              )
              .catch(() => undefined);
          }
        }
      },
      fatal: (reason) => {
        log.error("sidecar-fatal", { reason });
        // The window in use, else the main one. No path in the text: paths never reach a page.
        const focused = BrowserWindow.getFocusedWindow();
        void notice(
          focused && windows.has(focused.webContents.id) ? focused.webContents.id : null,
          {
            type: "error",
            message:
              reason === "too-many-crashes"
                ? "The storage engine keeps stopping. Your notes on disk are safe. The app's log folder has the details."
                : "The storage engine is not available. Your notes on disk are safe.",
            detail: "",
            buttons: ["OK"],
            defaultId: 0,
            cancelId: 0,
          },
        );
      },
    },
  });

  // 6. Guards on every web contents.
  /** Popup window id -> the window that opened it (AI: a popup reaches at most its opener's declared origins). */
  const openers = new Map<number, number>();
  const consoleLimiter = createConsoleLimiter();
  app.on("web-contents-created", (_e, contents) => {
    installGuards(
      contents,
      log,
      () => windowOptions(null),
      () => contents.id === mainWindow?.webContents.id,
    );
    // Warnings and errors of the page (an uncaught error is one) go to main.log, to debug what a window did.
    if (contents.getType() === "window") {
      const id = contents.id;
      contents.once("destroyed", () => consoleLimiter.forget(id));
      contents.on("console-message", (e) => {
        // The main frame of an app window only: a plugin or embed frame can say anything.
        if (!fromMainFrame(e.frame) || !consoleLimiter.allow(contents.id)) return;
        const r = consoleRecord(e.level, e.message, e.sourceId, e.lineNumber);
        if (!r) return;
        if (r.event === "renderer-error") log.error(r.event, r.fields);
        else log.info(r.event, r.fields);
      });
    }
    // Emitted while the popup is created, before its page can send anything.
    contents.on("did-create-window", (child) => {
      const childId = child.webContents.id;
      openers.set(childId, contents.id);
      child.once("closed", () => openers.delete(childId));
    });
  });
  app.on("browser-window-created", (_e, win) => {
    const id = win.webContents.id;
    windows.set(id, win);
    // A window's connection ends with its page: reload, navigation, renderer crash or close.
    win.webContents.on("did-start-navigation", (d) => {
      if (d.isMainFrame && !d.isSameDocument) {
        void boundary.close(id);
        readyWindows.delete(id); // the new page subscribes again
        pageDialogs.gone(id, false); // the new page listens again (an unanswered notice goes to it)
        // The old page is gone (its pagehide flush ran): it no longer holds a layer switch back.
        coordinator?.gone(id);
        // The watchdog records the layer that serves this navigation; the page's boot report counts for that layer.
        if (isAppOrigin(d.url)) void layerReady.then(() => watchdog?.arm(id));
        else watchdog?.disarm(id);
      }
    });
    win.webContents.on("render-process-gone", () => {
      pluginNet.forget(id);
      void boundary.close(id);
      pageDialogs.gone(id, false);
      coordinator?.gone(id);
      watchdog?.windowFailed(id, "render-gone");
    });
    win.webContents.on("did-fail-load", (_e, code, _desc, url, isMainFrame) => {
      // -3 (aborted): a newer navigation replaced this one, not a failure of the page.
      if (isMainFrame && code !== -3 && isAppOrigin(url)) watchdog?.windowFailed(id, "load-failed");
    });
    win.on("closed", () => {
      pluginNet.forget(id);
      void boundary.close(id);
      windows.delete(id);
      pageDialogs.gone(id, true);
      coordinator?.gone(id);
      watchdog?.disarm(id);
    });
  });

  // Files from "Open with" or a second launch wait here until the page has subscribed; the page offers
  // them as an import into the open vault (the original file is never written).
  const pendingFiles: OpenedFile[] = [];
  const readyWindows = new Set<number>();
  const flushFiles = (): void => {
    const win = mainWindow;
    if (!win || win.isDestroyed() || !readyWindows.has(win.webContents.id)) return;
    if (pendingFiles.length === 0) return;
    win.webContents.send(CHANNELS.filesOpen, pendingFiles.splice(0));
  };
  let vaultSettled: Promise<void> = Promise.resolve();
  const queueArgv = (argv: readonly string[]): void => {
    void vaultSettled
      .then(() =>
        openedFiles(argv, {
          platform: process.platform,
          currentRoot: () => boundary.currentRoot(),
          resolveInCurrent: (p) => boundary.resolveInCurrent(p),
        }),
      )
      .then((files) => {
        pendingFiles.push(...files);
        flushFiles();
      })
      .catch(() => {
        log.error("open-files-failed", {});
      });
  };

  // Second launch: focus the first window, then handle its file arguments.
  app.on("second-instance", (_e, argv) => {
    const win = mainWindow;
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.focus();
    queueArgv(argv);
  });
  app.on("window-all-closed", () => {
    app.quit();
  });

  void app.whenReady().then(async () => {
    // The web layer to serve: the embedded one, or a verified downloaded one (signed web-layer updates).
    const embedded = await embeddedSource(webRoot).catch((): EmbeddedSource => {
      log.error("web-files-unreadable", {});
      return {
        id: null,
        version: "0.0.0",
        listed: new Set(),
        hashes: new Map(),
        read: () => Promise.reject(new Error("not listed")),
      };
    });
    const appWindows = (): BrowserWindow[] =>
      [...windows.values()].filter((w) => !w.isDestroyed() && isAppOrigin(w.webContents.getURL()));
    const reload = createReloadCoordinator({
      appWindows: () =>
        appWindows().map((w) => ({
          id: w.webContents.id,
          prepare: (token) => {
            w.webContents.send(CHANNELS.webPrepare, token);
          },
        })),
      log,
    });
    coordinator = reload;
    // Test keys, a loopback feed and a shorter boot timeout exist only in an unpackaged app.
    const webLayer = createWebLayerUpdater({
      store: createWebStore(join(userData, "web-layer")),
      embedded,
      shell: {
        shellApi: SHELL_API,
        cspSha256: createHash("sha256").update(shellCspDigestInput()).digest("hex"),
        keys: trustedKeys({
          packaged: app.isPackaged,
          env: process.env,
          testKeyDir: join(__dirname, "..", "..", "test", "fixtures"),
        }),
      },
      feed: app.isPackaged ? DEFAULT_WEB_FEED : (process.env.POSTAPAD_WEB_FEED ?? null),
      allowLocalFeed: !app.isPackaged,
      fetch: (url, init) => fetch(url, init),
      log,
      emit: (state) => {
        for (const w of appWindows()) w.webContents.send(CHANNELS.webChanged, state);
      },
      flushWindows: (onWaiting) => reload.flush(onWaiting),
      reloadWindows: () => {
        for (const w of appWindows()) w.webContents.reload();
      },
    });
    layerReady = webLayer.init().then(
      () => undefined,
      () => {
        log.error("web-layer-init-failed", {});
      },
    );
    const dog = createWatchdog({
      timeoutMs: bootTimeoutMs(app.isPackaged, process.env),
      // Only a downloaded layer that is served and has not booted yet is watched.
      probation: () => {
        const id = webLayer.probation();
        return id !== null && webLayer.current().id === id ? id : null;
      },
      served: () => webLayer.current().id,
      onFail: (id, reason) => {
        log.error("web-layer-boot-failed", { id, reason });
        void webLayer.bootFailed(id);
      },
    });
    watchdog = dog;

    protocol.handle("app", async (request) => {
      await layerReady;
      const r = await serveLayered(
        request.method,
        request.url,
        request.headers.get("sec-fetch-dest") ?? "",
        {
          current: () => webLayer.current(),
          fallbacks: () => webLayer.fallbacks(),
          // CSP, MIME types and shell-owned files stay with the shell whatever layer runs.
          readShell: (path) => readFile(join(webRoot, path)),
          isCorrupt: (e) => e instanceof CorruptBlobError,
          onCorrupt: (layer) => {
            log.error("web-layer-corrupt", { id: layer.id });
            return layer.id !== null ? webLayer.corrupt(layer.id) : undefined;
          },
          onUnreadable: () => {
            log.error("web-file-unreadable", {});
          },
        },
      );
      return new Response(r.body, { status: r.status, headers: r.headers });
    });

    // Run folders an earlier session could not remove (it quit during a CLI run).
    sweepRunDirs(tmpdir());
    installSession(session.defaultSession, log, pluginNet);
    if (process.platform !== "darwin") Menu.setApplicationMenu(null);
    remoteAccess = new RemoteAccess({
      serve: (params) => boundary.serve(params),
      currentVaultId: async () => (await boundary.vault.current())?.id ?? null,
      // In user data, one folder per vault and never inside the vault (it holds the server's private key).
      dataDir: (vaultId) => join(userData, "remote-access", vaultId),
      interfaces: () => networkInterfaces(),
      confirm: async (bind, port) => {
        if (testConfirm === "ok" || testConfirm === "cancel") {
          appendFileSync(
            join(userData, "test-confirm.jsonl"),
            JSON.stringify({ type: "remote-access", bind, port }) + "\n",
          );
          return testConfirm === "ok";
        }
        // Always the OS dialog: a yes opens a network port, so the page can never answer it.
        const q = remoteQuestion(
          bind,
          port,
          app.getLocale().toLowerCase().startsWith("ko") ? "ko" : "en",
        );
        const response = await nativeBox(mainWindow ? mainWindow.webContents.id : null, {
          type: "warning",
          message: q.message,
          detail: q.detail,
          buttons: q.buttons,
          defaultId: 1,
          cancelId: 1,
        });
        return response === 0;
      },
      load: () => readJsonFile(join(userData, "remote-access.json")),
      save: (value) => writeJsonDurable(join(userData, "remote-access.json"), value),
      changed: (state) => {
        for (const w of windows.values()) {
          if (!w.isDestroyed()) w.webContents.send(CHANNELS.remoteChanged, state);
        }
      },
      log,
    });
    const remote = remoteAccess;

    registerIpc({
      remoteAccess: {
        state: () => remote.state(),
        start: (config) => remote.start(config),
        stop: () => remote.stop(),
        admin: (method, params) => remote.admin(method, params),
        peer: (call) => remote.peer(call),
      },
      log,
      boundary,
      windows,
      // A window that is neither a recorded popup nor the main window gets an opener no window has: nothing.
      openerOf: (id) => openers.get(id) ?? (id === mainWindow?.webContents.id ? null : -1),
      aiKeys: createKeyRegistry({
        file: join(userData, "ai-keys.json"),
        crypto: {
          available: () => safeStorage.isEncryptionAvailable(),
          encrypt: (plain) => safeStorage.encryptString(plain),
          decrypt: (data) => safeStorage.decryptString(data),
        },
      }),
      aiFetch: (url, init) => fetch(url, init),
      aiAgy: createAgyService({
        enabled: agyProviderEnabled(process.env),
        file: join(userData, "ai-agy.json"),
        log,
        // A grant, so an OS dialog the page cannot answer (in an automated run: always "no").
        confirm: async (windowId, version) =>
          (await nativeBox(windowId, {
            type: "warning",
            message: `Allow Antigravity CLI ${version}?`,
            detail: `Postapad limits the CLI to text answers. These limits were checked with version ${AGY_CHECKED_VERSION}, not with ${version}, so this version may behave differently, for example edit files or run commands.`,
            buttons: ["Allow this version", "Cancel"],
            defaultId: 1,
            cancelId: 1,
          })) === 0,
        pick: async (windowId) => {
          const parent = parentOf(windowId);
          const options = { properties: ["openFile" as const] };
          const res = parent
            ? await dialog.showOpenDialog(parent, options)
            : await dialog.showOpenDialog(options);
          return res.canceled ? null : (res.filePaths[0] ?? null);
        },
      }),
      // The embedded version comes from its release.json, like every stored layer's.
      webVersion: () => webLayer.current().version,
      updater: createUpdater({
        currentVersion: app.getVersion(),
        // An unpacked app checks only against a test feed; without one its update check is off.
        feedUrl: app.isPackaged ? DEFAULT_FEED_URL : (process.env.POSTAPAD_UPDATE_FEED ?? null),
        allowLocalFeed: !app.isPackaged,
        // Read only while the API is rate limited (one exact github.com path, see isAllowedFallbackUrl).
        fallbackUrl: app.isPackaged ? DEFAULT_FALLBACK_URL : null,
        fetch: (url, init) => fetch(url, init),
        log,
        emit: (state) => {
          for (const w of windows.values()) {
            if (!w.isDestroyed() && isAppOrigin(w.webContents.getURL()))
              w.webContents.send(CHANNELS.updateState, state);
          }
        },
        openExternal: (url) => shell.openExternal(url),
        // One setting and one button cover both checks; nothing is requested at start unless asked.
        web: webLayer,
      }),
      webLayer: {
        state: () => webLayer.state(),
        download: () => webLayer.download(),
        cancel: () => webLayer.cancel(),
        apply: () => webLayer.apply(),
        applyAnyway: () => {
          reload.applyAnyway();
        },
        prepared: (windowId, token) => {
          reload.prepared(windowId, token);
        },
        // Reports count for the layer that served the sender's page (recorded at its navigation), not for the id
        // the page names nor the layer served now: a page of the old layer can never confirm or fail the new one.
        booted: (windowId, id) => {
          // The page has flushers from now on, also when its report comes too late for the watchdog.
          reload.booted(windowId);
          const r = dog.booted(windowId);
          if (r.layer !== id) log.info("web-layer-boot-report", { page: id, served: r.layer });
          if (r.late) log.info("web-layer-late-boot", { id: r.layer });
          else if (r.confirm && r.layer !== null) void webLayer.booted(r.layer);
        },
        bootFailed: (windowId) => {
          dog.pageFailed(windowId);
        },
      },
      filesReady: (id) => {
        readyWindows.add(id);
        flushFiles();
      },
      syncState: gitState,
      github: createGithubGateway({
        store: gitTokens,
        currentVaultId: async () => (await boundary.vault.current())?.id ?? null,
        // Main's own fetch (not the page session): only `https://api.github.com`, through the pinned fetch. An
        // unpackaged app may send those requests to a loopback test server (POSTAPAD_GITHUB_API).
        fetch: withDevOrigin(
          (url, init) => fetch(url, init),
          app.isPackaged ? null : loopbackApiOrigin(process.env.POSTAPAD_GITHUB_API),
        ),
        canRemember: () => safeStorage.isEncryptionAvailable(),
        transportFor: githubRestTransport,
        log,
        now: () => Date.now(),
      }),
      dialogs: pageDialogs,
      plugins: {
        net: pluginNet,
        // Main's own fetch (no session, so no cookies or saved sign-ins). An unpackaged app also takes a loopback
        // http server, for the desktop tests.
        // A grant after the page loaded: always the OS dialog, which the page cannot answer or fake.
        askNet: async (windowId, req) => {
          if (testConfirm === "ok" || testConfirm === "cancel") {
            appendFileSync(
              join(userData, "test-confirm.jsonl"),
              JSON.stringify({ type: "plugin-net", origin: req.origin, kind: req.kind }) + "\n",
            );
            return testConfirm === "ok";
          }
          const q = netQuestion(req);
          const response = await nativeBox(windowId, {
            type: "question",
            message: q.message,
            detail: q.detail,
            buttons: ["Allow", "Cancel"],
            defaultId: 1,
            cancelId: 1,
          });
          return response === 0;
        },
        download: (windowId, url) =>
          downloadPackage(url, {
            fetch: (u, init) => fetch(u, init),
            allowLoopbackHttp: !app.isPackaged,
            confirm: async (u) => {
              if (testConfirm === "ok" || testConfirm === "cancel") {
                appendFileSync(
                  join(userData, "test-confirm.jsonl"),
                  JSON.stringify({ type: "plugin-download", origin: new URL(u).origin }) + "\n",
                );
                return testConfirm === "ok";
              }
              // Always the OS dialog: a yes lets the page reach a host its policy does not admit.
              const q = downloadQuestion(u);
              const response = await nativeBox(windowId, {
                type: "question",
                message: q.message,
                detail: q.detail,
                buttons: ["Download", "Cancel"],
                defaultId: 1,
                cancelId: 1,
              });
              return response === 0;
            },
          }),
      },
    });

    setInterval(() => {
      boundary.liveness();
    }, 10_000).unref();
    // The window comes first with a "starting" screen; the first sidecar handshake never blocks it.
    const first = createMainWindow(userData);
    mainWindow = first;
    log.info("window-opened", {});
    // A test or developer vault (never honoured in a packaged app), else the last one used.
    vaultSettled = openFirstVault(
      first,
      !app.isPackaged ? (process.env.POSTAPAD_VAULT ?? null) : null,
    );
    queueArgv(process.argv);
  });

  /** Opens the first vault; on failure asks (Retry / Choose another folder / Quit) and then loads the app. */
  async function openFirstVault(win: BrowserWindow, folder: string | null): Promise<void> {
    for (;;) {
      const r = await boundary.startup(folder);
      if (win.isDestroyed()) return;
      if (r.state !== "failed") break;
      // The start-up screen has no app page yet: the OS dialog.
      const choice = await nativeBox(win.webContents.id, {
        type: "error",
        message: "Postapad could not open your vault.",
        detail: `${r.message} Your notes on disk are safe.`,
        buttons: ["Retry", "Choose another folder", "Quit"],
        defaultId: 0,
        cancelId: 2,
      });
      if (win.isDestroyed()) return;
      if (choice === 2) {
        app.quit();
        return;
      }
      if (choice === 1) {
        try {
          if ((await boundary.vault.choose(win.webContents.id)) !== null) break;
        } catch {
          /* already reported; ask again */
        }
        if (win.isDestroyed()) return;
      }
    }
    // `--safe-mode` opens the page with the web app's safe-mode address; "Restart normally" in the page drops it.
    void win.loadURL(startUrl(APP_URL, process.argv));
  }

  app.on("before-quit", () => {
    log.info("quit", {});
  });
  // Every window is closed by now (its pending saves were sent): end the sidecar cleanly before exiting.
  let sidecarStopped = false;
  app.on("will-quit", (e) => {
    if (sidecarStopped) return;
    e.preventDefault();
    void boundary.shutdown().finally(() => {
      sidecarStopped = true;
      // Quit again only after this event's dispatch has returned: when there was nothing to stop the
      // promise settles inside the dispatch, and a quit requested there is ignored (the app never exits).
      setImmediate(() => app.quit());
    });
  });
}

/** The storage binary: resources/bin when packaged, the cargo build output otherwise. */
function sidecarBinary(): string {
  return sidecarBinaryPath({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    platform: process.platform,
    mainDir: __dirname,
    override: process.env.POSTAPAD_BIN,
  });
}

function forbiddenContext(userData: string): ForbiddenContext {
  const e = process.env;
  const systemDirs =
    process.platform === "win32"
      ? [e.WINDIR, e.SystemRoot, e.ProgramFiles, e["ProgramFiles(x86)"], e.ProgramData]
      : ["/usr", "/etc", "/bin", "/sbin", "/var", "/System", "/Library", "/proc", "/sys"];
  return {
    platform: process.platform,
    home: homedir(),
    userData,
    appInstall: dirname(app.getPath("exe")),
    systemDirs: systemDirs.filter((d): d is string => typeof d === "string" && d !== ""),
  };
}

/** The folder the app:// handler serves: the packaged web layer, or POSTAPAD_WEB_ROOT in a dev run. */
function resolveWebRoot(): string {
  return resolve(
    !app.isPackaged && process.env.POSTAPAD_WEB_ROOT
      ? process.env.POSTAPAD_WEB_ROOT
      : join(__dirname, "..", "web"),
  );
}

let cachedIcon: Electron.NativeImage | null | undefined;
/** The app icon for every window and the taskbar: the web build's own icon, so dev and packaged runs agree. */
function windowIcon(): Electron.NativeImage | undefined {
  if (cachedIcon === undefined) {
    try {
      const img = nativeImage.createFromBuffer(
        readFileSync(join(resolveWebRoot(), "icons", "icon-512.png")),
      );
      cachedIcon = img.isEmpty() ? null : img;
    } catch {
      cachedIcon = null;
    }
  }
  return cachedIcon ?? undefined;
}

/** Section 2: the one place that decides window options. */
function windowOptions(
  size: { width: number; height: number } | null,
): BrowserWindowConstructorOptions {
  return {
    width: size?.width ?? DEFAULT_SIZE.width,
    height: size?.height ?? DEFAULT_SIZE.height,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    icon: windowIcon(),
    ...frameOptions(process.platform, nativeTheme.shouldUseDarkColors),
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#1b1d21" : "#f7f8fa",
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      safeDialogs: true,
      navigateOnDragDrop: false,
      spellcheck: process.platform === "win32",
      devTools: !app.isPackaged,
      preload: join(__dirname, "..", "preload", "index.cjs"),
    },
  };
}

const APP_URL = "app://postapad/";

/** Shown until the first vault is open: a static page of the shell itself (no script, no network). */
const STARTING_URL = `data:text/html;charset=utf-8,${encodeURIComponent(
  `<!doctype html><meta charset="utf-8"><title>Postapad</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
html{color-scheme:light dark}
body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;font:15px system-ui,sans-serif;background:#f7f8fa;color:#1b1d21}
@media (prefers-color-scheme:dark){body{background:#1b1d21;color:#e6e8eb}}
progress{width:min(360px,70vw);height:8px}
</style><body><div style="text-align:center"><p>Opening your vault…</p><progress id="p" hidden></progress><p id="t" role="status"></p></div>`,
)}`;

function createMainWindow(userData: string): BrowserWindow {
  const stateFile = join(userData, "window-state.json");
  const areas = screen.getAllDisplays().map((d) => d.workArea);
  const saved = sanitizeWindowState(readJson(stateFile), areas);
  const base = windowOptions(saved ?? null);
  const win = new BrowserWindow(
    saved ? { ...base, x: saved.x, y: saved.y } : { ...base, center: true },
  );
  if (saved?.maximized) win.maximize();

  const save = (): void => {
    if (win.isDestroyed()) return;
    const b = win.isMaximized() ? win.getNormalBounds() : win.getBounds();
    try {
      writeJsonAtomic(stateFile, { ...b, maximized: win.isMaximized() });
    } catch {
      /* best effort */
    }
  };
  let timer: NodeJS.Timeout | null = null;
  const coalesced = (): void => {
    timer ??= setTimeout(() => {
      timer = null;
      save();
    }, 400);
  };
  win.on("resize", coalesced);
  win.on("move", coalesced);
  win.on("close", save);
  win.once("ready-to-show", () => {
    win.show();
  });
  void win.loadURL(STARTING_URL);
  return win;
}

/** Read the saved size for note windows (they cascade from the opener). */
function noteWindowSize(userData: string): { width: number; height: number } | null {
  return sanitizeSize(readJson(join(userData, "window-state.json")));
}

function installGuards(
  contents: WebContents,
  log: ReturnType<typeof createLogger>,
  optionsFor: () => BrowserWindowConstructorOptions,
  isMainWindow: () => boolean,
): void {
  const blockTopNavigation = (event: { preventDefault(): void }, url: string): void => {
    if (isNavigationAllowed(url)) return;
    event.preventDefault();
    log.error("navigation-blocked", { scheme: schemeOf(url) });
  };
  contents.on("will-navigate", blockTopNavigation);
  contents.on("will-redirect", blockTopNavigation);
  contents.on("will-frame-navigate", (event) => {
    if (event.isMainFrame) return; // covered above
    if (!isFrameNavigationAllowed(event.url, requestFrameOf(event.initiator), isMainWindow())) {
      event.preventDefault();
      log.error("navigation-blocked", { scheme: schemeOf(event.url), frame: true });
    }
  });
  contents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });
  // Without a handler Electron picks the first Bluetooth device it finds: cancel every chooser.
  contents.on("select-bluetooth-device", (event, _devices, callback) => {
    event.preventDefault();
    callback("");
  });
  contents.setWindowOpenHandler(({ url, features }) => {
    const d = decideWindowOpen(url);
    if (d.action === "allow-app-window") {
      // Same window options (and so the same security settings) as the main window; the place is the one the
      // page asked for, kept on a screen.
      // A pane window (the group view) is a narrow list: it may be smaller than a note window.
      const min = d.kind === "pane" ? PANE_WINDOW_MIN : undefined;
      const bounds = noteWindowBounds(
        features,
        min ? null : noteWindowSize(app.getPath("userData")),
        screen.getAllDisplays().map((x) => x.workArea),
        min,
      );
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          ...optionsFor(),
          ...bounds,
          ...(min ? { minWidth: min.width, minHeight: min.height } : {}),
          show: true,
        },
      };
    }
    if (d.action === "external") {
      void shell.openExternal(d.url).catch(() => {
        log.error("open-external-failed", {});
      });
      return { action: "deny" };
    }
    log.error("window-open-blocked", { scheme: schemeOf(url) });
    return { action: "deny" };
  });
}

function installSession(
  ses: Electron.Session,
  log: ReturnType<typeof createLogger>,
  pluginNet: PluginNet,
): void {
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    const mediaTypes = "mediaTypes" in details ? (details.mediaTypes ?? []) : [];
    callback(isPermissionAllowed(permission, details.requestingUrl, mediaTypes));
  });
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) =>
    isPermissionAllowed(
      permission,
      requestingOrigin,
      "mediaType" in details && details.mediaType ? [details.mediaType] : [],
    ),
  );
  ses.setDevicePermissionHandler(() => false);
  ses.on("select-hid-device", (event, _d, callback) => {
    event.preventDefault();
    callback();
  });
  ses.on("select-serial-port", (event, _l, _w, callback) => {
    event.preventDefault();
    callback("");
  });
  ses.on("select-usb-device", (event, _d, callback) => {
    event.preventDefault();
    callback();
  });
  // Dictionaries are never fetched: point the download at a loopback port nothing listens on.
  ses.setSpellCheckerDictionaryDownloadURL("http://127.0.0.1:9/");
  ses.on("will-download", (event, item, initiator) => {
    if (!isDownloadAllowed(item.getURL(), initiator?.getURL() ?? "")) {
      event.preventDefault();
      log.error("download-blocked", { scheme: schemeOf(item.getURL()) });
      return;
    }
    item.setSaveDialogOptions({
      defaultPath: join(app.getPath("documents"), item.getFilename()),
    });
  });
  ses.webRequest.onBeforeRequest((details, callback) => {
    // A fetch of the main window's page to an origin it declared for its plugins at load; everything else as before.
    if (
      pluginNet.admits({
        url: details.url,
        resourceType: details.resourceType,
        webContentsId: details.webContentsId,
        frame: frameKeyOf(details.frame),
        parent: frameParentKeyOf(details.frame),
        frameUrl: requestFrameOf(details.frame)?.url ?? null,
      })
    ) {
      callback({ cancel: false });
      return;
    }
    const cancel = shouldCancelRequest({
      url: details.url,
      resourceType: details.resourceType,
      referrer: details.referrer,
      frame: requestFrameOf(details.frame),
    });
    if (cancel) log.error("request-blocked", { scheme: schemeOf(details.url) });
    callback({ cancel });
  });
  if (!existsSync(app.getPath("userData"))) log.info("first-run", {});
}
