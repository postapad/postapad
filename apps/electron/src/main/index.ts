// Electron main process entry: identity, single instance, the privileged app:// origin, guards, windows.
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  nativeImage,
  nativeTheme,
  protocol,
  screen,
  session,
  shell,
  type BrowserWindowConstructorOptions,
  type WebContents,
} from "electron";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createBoundary } from "./boundary";
import { openedFiles } from "./open-files";
import { sidecarBinaryPath } from "./sidecar/binary";
import { minimalEnv } from "./sidecar/host";
import { registerIpc } from "./ipc";
import { createUpdater, DEFAULT_FEED_URL } from "./update/checker";
import { createLogger } from "./log";
import {
  decideWindowOpen,
  isDownloadAllowed,
  isFrameNavigationAllowed,
  isNavigationAllowed,
  isPermissionAllowed,
  schemeOf,
  shouldCancelRequest,
} from "./policy";
import { isAppOrigin, resolveRequest, responseHeaders } from "./routing";
import {
  DEFAULT_SIZE,
  MIN_HEIGHT,
  MIN_WIDTH,
  readJson,
  sanitizeSize,
  sanitizeWindowState,
  writeJsonAtomic,
} from "./window-state";
import { frameOptions, noteWindowBounds } from "./window-features";
import { CHANNELS, type OpenedFile } from "@postapad/core";
import type { ForbiddenContext } from "./vault/folder-check";

// 1. Identity: permanent once released.
app.setName("Postapad");
if (process.platform === "win32") app.setAppUserModelId("dev.isaack.postapad");
const testUserData = !app.isPackaged ? process.env.POSTAPAD_USER_DATA : undefined;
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
  const listed = loadListedFiles(webRoot);
  const webVersion = readWebVersion(webRoot);

  let mainWindow: BrowserWindow | null = null;
  const windows = new Map<number, BrowserWindow>();
  const parentOf = (windowId: number | null): BrowserWindow | undefined => {
    const w = windowId === null ? mainWindow : windows.get(windowId);
    return w && !w.isDestroyed() ? w : undefined;
  };
  const binary = sidecarBinary();
  const boundary = createBoundary({
    log,
    vaultsFile: join(userData, "vaults.json"),
    documentsDir: app.getPath("documents"),
    forbidden: forbiddenContext(userData),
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
        const parent = parentOf(windowId);
        const options = { type: "error" as const, message, buttons: ["OK"] };
        void (parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options));
      },
      showItemInFolder: (path) => {
        shell.showItemInFolder(path);
      },
      openPath: async (path) => {
        await shell.openPath(path);
      },
      vaultChanged: (ref) => {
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
          // The start-up page is static and has no script of its own: main updates it.
          if (w.webContents.getURL().startsWith("data:")) {
            const text = `${app.getLocale().startsWith("ko") ? "저장소 색인 중…" : "Indexing vault…"} ${done} / ${total}`;
            void w.webContents
              .executeJavaScript(
                `{const p=document.getElementById("p"),t=document.getElementById("t");p.hidden=false;p.max=${Number(total)};p.value=${Number(done)};t.textContent=${JSON.stringify(text)}}`,
              )
              .catch(() => undefined);
          }
        }
      },
      fatal: (reason) => {
        log.error("sidecar-fatal", { reason });
        void dialog.showMessageBox({
          type: "error",
          message:
            reason === "too-many-crashes"
              ? `The storage engine keeps stopping. Your notes on disk are safe. Log folder: ${join(userData, "logs")}`
              : "The storage engine is not available. Your notes on disk are safe.",
          buttons: ["OK"],
        });
      },
    },
  });

  // 6. Guards on every web contents.
  app.on("web-contents-created", (_e, contents) => {
    installGuards(contents, log, () => windowOptions(null));
  });
  app.on("browser-window-created", (_e, win) => {
    const id = win.webContents.id;
    windows.set(id, win);
    // A window's connection ends with its page: reload, navigation, renderer crash or close.
    win.webContents.on("did-start-navigation", (d) => {
      if (d.isMainFrame && !d.isSameDocument) {
        void boundary.close(id);
        readyWindows.delete(id); // the new page subscribes again
      }
    });
    win.webContents.on("render-process-gone", () => void boundary.close(id));
    win.on("closed", () => {
      void boundary.close(id);
      windows.delete(id);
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
    protocol.handle("app", async (request) => {
      const dest = request.headers.get("sec-fetch-dest") ?? "";
      const r = resolveRequest(request.method, request.url, dest, listed);
      const headers = responseHeaders(r.mime);
      if (r.status !== 200 || !r.file) {
        return new Response(r.status === 404 ? "Not found" : "Bad request", {
          status: r.status,
          headers,
        });
      }
      try {
        const body = await readFile(join(webRoot, r.file));
        return new Response(request.method === "HEAD" ? null : body, { status: 200, headers });
      } catch {
        log.error("web-file-unreadable", {});
        return new Response("Not found", { status: 404, headers });
      }
    });

    installSession(session.defaultSession, log);
    if (process.platform !== "darwin") Menu.setApplicationMenu(null);
    registerIpc({
      log,
      boundary,
      windows,
      webVersion,
      updater: createUpdater({
        currentVersion: app.getVersion(),
        // An unpacked app checks only against a test feed; without one its update check is off.
        feedUrl: app.isPackaged ? DEFAULT_FEED_URL : (process.env.POSTAPAD_UPDATE_FEED ?? null),
        allowLocalFeed: !app.isPackaged,
        fetch: (url, init) => fetch(url, init),
        log,
        emit: (state) => {
          for (const w of windows.values()) {
            if (!w.isDestroyed() && isAppOrigin(w.webContents.getURL()))
              w.webContents.send(CHANNELS.updateState, state);
          }
        },
        openExternal: (url) => shell.openExternal(url),
      }),
      filesReady: (id) => {
        readyWindows.add(id);
        flushFiles();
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
      const choice = await dialog.showMessageBox(win, {
        type: "error",
        message: "Postapad could not open your vault.",
        detail: `${r.message} Your notes on disk are safe.`,
        buttons: ["Retry", "Choose another folder", "Quit"],
        defaultId: 0,
        cancelId: 2,
        noLink: true,
      });
      if (win.isDestroyed()) return;
      if (choice.response === 2) {
        app.quit();
        return;
      }
      if (choice.response === 1) {
        try {
          if ((await boundary.vault.choose(win.webContents.id)) !== null) break;
        } catch {
          /* already reported; ask again */
        }
        if (win.isDestroyed()) return;
      }
    }
    void win.loadURL(APP_URL);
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

/** Paths listed in web/files.json; the handler serves nothing else. */
function loadListedFiles(webRoot: string): ReadonlySet<string> {
  try {
    const raw = JSON.parse(readFileSync(join(webRoot, "files.json"), "utf8")) as unknown;
    if (!Array.isArray(raw)) return new Set();
    return new Set(
      raw.flatMap((e: unknown) =>
        typeof e === "object" && e !== null && typeof (e as { path?: unknown }).path === "string"
          ? [(e as { path: string }).path]
          : [],
      ),
    );
  } catch {
    return new Set();
  }
}

function readWebVersion(webRoot: string): string {
  try {
    const html = readFileSync(join(webRoot, "index.html"), "utf8");
    return /<meta name="postapad-version" content="([^"]{1,32})"/.exec(html)?.[1] ?? "unknown";
  } catch {
    return "unknown";
  }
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
    if (!isFrameNavigationAllowed(event.url)) {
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
      const bounds = noteWindowBounds(
        features,
        noteWindowSize(app.getPath("userData")),
        screen.getAllDisplays().map((x) => x.workArea),
      );
      return {
        action: "allow",
        overrideBrowserWindowOptions: { ...optionsFor(), ...bounds, show: true },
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

function installSession(ses: Electron.Session, log: ReturnType<typeof createLogger>): void {
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    callback(isPermissionAllowed(permission, details.requestingUrl));
  });
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) =>
    isPermissionAllowed(permission, requestingOrigin),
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
    const cancel = shouldCancelRequest({
      url: details.url,
      resourceType: details.resourceType,
      referrer: details.referrer,
    });
    if (cancel) log.error("request-blocked", { scheme: schemeOf(details.url) });
    callback({ cancel });
  });
  if (!existsSync(app.getPath("userData"))) log.info("first-run", {});
}
