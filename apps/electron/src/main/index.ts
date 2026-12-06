// Electron main process entry: identity, single instance, the privileged app:// origin, guards, windows.
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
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
import { minimalEnv } from "./sidecar/host";
import { registerIpc } from "./ipc";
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
import { resolveRequest, responseHeaders } from "./routing";
import {
  DEFAULT_SIZE,
  MIN_HEIGHT,
  MIN_WIDTH,
  readJson,
  sanitizeSize,
  sanitizeWindowState,
  writeJsonAtomic,
} from "./window-state";
import { CHANNELS } from "../shared/desktop-api";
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

  const webRoot = resolve(
    !app.isPackaged && process.env.POSTAPAD_WEB_ROOT
      ? process.env.POSTAPAD_WEB_ROOT
      : join(__dirname, "..", "web"),
  );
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
          if (w.isDestroyed()) continue;
          w.webContents.send(CHANNELS.vaultChanged, ref);
          w.webContents.reload();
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
      if (d.isMainFrame && !d.isSameDocument) void boundary.close(id);
    });
    win.webContents.on("render-process-gone", () => void boundary.close(id));
    win.on("closed", () => {
      void boundary.close(id);
      windows.delete(id);
    });
  });

  // Second launch: focus the first window.
  app.on("second-instance", () => {
    const win = mainWindow;
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.focus();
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
    registerIpc({ log, boundary, windows, webVersion });

    // A test or developer vault (never honoured in a packaged app), else the last one used.
    await boundary.startup(!app.isPackaged ? (process.env.POSTAPAD_VAULT ?? null) : null);
    setInterval(() => {
      boundary.liveness();
    }, 10_000).unref();
    mainWindow = createMainWindow(userData);
    log.info("window-opened", {});
  });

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
      app.quit();
    });
  });
}

/** The storage binary: next to the app when packaged, the cargo build output otherwise. */
function sidecarBinary(): string {
  const exe = process.platform === "win32" ? "postapad.exe" : "postapad";
  if (app.isPackaged) return join(process.resourcesPath, exe);
  if (process.env.POSTAPAD_BIN) return resolve(process.env.POSTAPAD_BIN);
  return resolve(__dirname, "..", "..", "..", "..", "target", "debug", exe);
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

/** Section 2: the one place that decides window options. */
function windowOptions(
  size: { width: number; height: number } | null,
): BrowserWindowConstructorOptions {
  return {
    width: size?.width ?? DEFAULT_SIZE.width,
    height: size?.height ?? DEFAULT_SIZE.height,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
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
  void win.loadURL("app://postapad/");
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
  contents.setWindowOpenHandler(({ url }) => {
    const d = decideWindowOpen(url);
    if (d.action === "allow-app-window") {
      const size = noteWindowSize(app.getPath("userData"));
      return {
        action: "allow",
        overrideBrowserWindowOptions: { ...optionsFor(), ...(size ?? {}) },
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
  ses.on("will-download", (event, item) => {
    if (!isDownloadAllowed(item.getURL())) {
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
