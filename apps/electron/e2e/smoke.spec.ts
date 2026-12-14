import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Needs `npm run build` and `npm run build:web` first (the test:e2e:electron script does both).
const appDir = resolve(__dirname, "..");

let userData = "";
let vaultDir = "";
let app: ElectronApplication;
let page: Page;
const consoleErrors: string[] = [];
let loadErrors: string[] = [];

test.beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), "postapad-e2e-"));
  vaultDir = mkdtempSync(join(tmpdir(), "postapad-e2e-vault-"));
  app = await electron.launch({
    // A fake camera and microphone, so the camera test does not depend on the machine's devices: without a
    // microphone (CI runners) Chromium fails an audio request with NotFoundError before asking the app's permission
    // handler. Only the devices are fake; the permission handler still decides every request.
    args: [appDir, "--use-fake-device-for-media-stream"],
    env: { ...process.env, POSTAPAD_USER_DATA: userData, POSTAPAD_VAULT: vaultDir },
  });
  page = await app.firstWindow();
  page.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push(m.text());
  });
  await page.waitForLoadState("domcontentloaded");
  await page.waitForSelector("#app *", { timeout: 30_000 });
  loadErrors = [...consoleErrors]; // later tests probe blocked URLs on purpose
});

test.afterAll(async () => {
  await app.close();
  rmSync(userData, { recursive: true, force: true });
  rmSync(vaultDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test("shows the web app on app://postapad with the CSP header", async () => {
  expect(page.url()).toMatch(/^app:\/\/postapad\//);
  const res = await page.evaluate(async () => {
    const r = await fetch("/index.html");
    return {
      status: r.status,
      csp: r.headers.get("content-security-policy"),
      nosniff: r.headers.get("x-content-type-options"),
    };
  });
  expect(res.status).toBe(200);
  expect(res.csp).toContain("default-src 'self'");
  expect(res.csp).toContain("frame-ancestors 'none'");
  // The header keeps the meta tag's connect-src: the page holds the sharing relay connection (wss:, loopback ws:) and
  // makes the plugins' brokered requests (https:, loopback http). The connect lock and main's request filter narrow it.
  expect(res.csp).toContain(
    "connect-src 'self' https: http://localhost:* http://127.0.0.1:* wss: ws://localhost:* ws://127.0.0.1:*;",
  );
  // With no relay enabled and no plugin granted an origin, the page's own lock admits nothing outside the app.
  const lock = await page.evaluate(() =>
    document.querySelector('meta[data-postapad="connect-lock"]')?.getAttribute("content"),
  );
  expect(lock).toBe("connect-src 'self'");
  expect(res.nosniff).toBe("nosniff");
  const sw = await page.evaluate(async () => (await fetch("/sw.js")).status);
  expect(sw).toBe(404);
  const bad = await page.evaluate(async () => (await fetch("/a%5cb")).status);
  expect(bad).toBe(400);
});

test("camera permission is video only: audio is refused, video is not", async () => {
  const outcome = (constraints: { audio?: boolean; video?: boolean }) =>
    page.evaluate(async (c) => {
      try {
        const s = await navigator.mediaDevices.getUserMedia(c);
        for (const t of s.getTracks()) t.stop();
        return "granted";
      } catch (e) {
        return (e as DOMException).name;
      }
    }, constraints);
  // Both devices exist (fake ones, see the launch), so each answer is the permission handler's: audio is refused
  // outright, also together with video, and video alone is granted.
  const audio = await outcome({ audio: true });
  const both = await outcome({ audio: true, video: true });
  const video = await outcome({ video: true });
  expect(audio).toBe("NotAllowedError");
  expect(both).toBe("NotAllowedError");
  expect(video).toBe("granted");
});

test("page has no Node and a frozen, narrow desktop API", async () => {
  const r = await page.evaluate(() => {
    const g = globalThis as unknown as Record<string, unknown>;
    const d = g.postapadDesktop as Record<string, unknown>;
    return {
      require: typeof g.require,
      process: typeof g.process,
      ipc: typeof g.ipcRenderer,
      frozen: Object.isFrozen(d),
      keys: Object.keys(d).sort(),
      windowFrozen: Object.isFrozen(d.window),
      windowKeys: Object.keys(d.window as Record<string, unknown>).sort(),
      vaultKeys: Object.keys(d.vault as Record<string, unknown>).sort(),
      githubFrozen: Object.isFrozen(d.github),
      githubKeys: Object.keys(d.github as Record<string, unknown>).sort(),
      webLayerFrozen: Object.isFrozen(d.webLayer),
      webLayerKeys: Object.keys(d.webLayer as Record<string, unknown>).sort(),
      dialogsFrozen: Object.isFrozen(d.dialogs),
      dialogsKeys: Object.keys(d.dialogs as Record<string, unknown>).sort(),
      pluginsFrozen: Object.isFrozen(d.plugins),
      pluginsKeys: Object.keys(d.plugins as Record<string, unknown>).sort(),
      remoteFrozen: Object.isFrozen(d.remoteAccess),
      remoteKeys: Object.keys(d.remoteAccess as Record<string, unknown>).sort(),
      shellApi: d.shellApi,
    };
  });
  expect(r.require).toBe("undefined");
  expect(r.process).toBe("undefined");
  expect(r.ipc).toBe("undefined");
  expect(r.frozen).toBe(true);
  expect(r.keys).toEqual(
    [
      "ai",
      "backend",
      "dialogs",
      "files",
      "github",
      "info",
      "openExternal",
      "os",
      "plugins",
      "remoteAccess",
      "saveFile",
      "shellApi",
      "update",
      "vault",
      "webLayer",
      "window",
    ].sort(),
  );
  // Members of the nested window object, as documented in docs/DESKTOP.md section 6.
  // Plugins: a network declaration and a confirmed download; nothing that runs or installs code (section 17).
  expect(r.pluginsFrozen).toBe(true);
  expect(r.pluginsKeys).toEqual(["declareNet", "downloadFromUrl", "narrowNet", "requestNet"]);
  // Remote access: the embedded server's switch and the owner methods; no address or path crosses.
  expect(r.remoteFrozen).toBe(true);
  expect(r.remoteKeys).toEqual(["admin", "onState", "peer", "start", "state", "stop"]);
  expect(r.windowFrozen).toBe(true);
  expect(r.windowKeys).toEqual(["focus", "isAlwaysOnTop", "setAlwaysOnTop", "setTitleBarColor"]);
  expect(r.vaultKeys).toEqual(
    [
      "choose",
      "current",
      "forget",
      "onChanged",
      "onOpening",
      "open",
      "openDefault",
      "recent",
      "reveal",
    ].sort(),
  );
  // No member hands the page a token: the GitHub token stays in main (docs/DESKTOP.md section 13.1).
  expect(r.githubFrozen).toBe(true);
  expect(r.githubKeys).toEqual(["connect", "disconnect", "request", "status", "syncState"]);
  expect(r.webLayerFrozen).toBe(true);
  expect(r.webLayerKeys).toEqual(
    [
      "apply",
      "applyAnyway",
      "bootFailed",
      "booted",
      "cancel",
      "download",
      "onPrepare",
      "onState",
      "prepared",
      "state",
    ].sort(),
  );
  expect(r.dialogsFrozen).toBe(true);
  expect(r.dialogsKeys).toEqual(["answer", "onAsk"]);
  // SHELL_API = 10 in packages/core, as documented in docs/DESKTOP.md section 6.
  expect(r.shellApi).toBe(10);
});

test("navigation away from the app is blocked", async () => {
  await page.evaluate(() => {
    globalThis.location.href = "https://example.com/";
  });
  await page.waitForTimeout(500);
  expect(page.url()).toMatch(/^app:\/\/postapad\//);
  const opened = await page.evaluate(() => globalThis.open("file:///C:/Windows") === null);
  expect(opened).toBe(true);
  expect(app.windows()).toHaveLength(1);
});

test("renderer is sandboxed and boot logged no console errors", async () => {
  const prefs = await app.evaluate(({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0]?.webContents as unknown as {
      getLastWebPreferences(): {
        contextIsolation?: boolean;
        sandbox?: boolean;
        nodeIntegration?: boolean;
      };
    };
    const p = wc.getLastWebPreferences();
    return { ci: p.contextIsolation, sb: p.sandbox, ni: p.nodeIntegration };
  });
  expect(prefs).toEqual({ ci: true, sb: true, ni: false });
  expect(loadErrors).toEqual([]);
});

interface Desktop {
  vault: { current(): Promise<unknown> };
  backend: {
    open(): Promise<{ hello: { sidecarApi: number } }>;
    request(req: { id: number; method: string; params: unknown }): void;
    onFrame(cb: (f: Record<string, unknown>) => void): () => void;
  };
}

/** Runs one request through the desktop bridge and resolves with its response frame. */
async function call(id: number, method: string, params: unknown): Promise<Record<string, unknown>> {
  return page.evaluate(
    ({ id, method, params }) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const d = (globalThis as unknown as { postapadDesktop: Desktop }).postapadDesktop;
        const off = d.backend.onFrame((f: Record<string, unknown>) => {
          if (f.t === "res" && f.id === id) {
            off();
            resolve(f);
          }
        });
        d.backend.request({ id, method, params });
      }),
    { id, method, params },
  );
}

test("opens the vault, creates and reads a note through the bridge, paths stay in main", async () => {
  const state = await page.evaluate(async () => {
    const d = (globalThis as unknown as { postapadDesktop: Desktop }).postapadDesktop;
    const vault = await d.vault.current();
    const session = await d.backend.open();
    return { vault, session };
  });
  expect(state.vault).toMatchObject({ available: true });
  expect(JSON.stringify(state)).not.toContain(vaultDir);
  expect(state.session.hello.sidecarApi).toBe(1);

  const id = "01JFD0000000000000000000A1";
  const text = `---
id: ${id}
created: 2026-12-05T10:00:00+09:00
updated: 2026-12-05T10:00:00+09:00
postapad: 1
---
한글 본문
`;
  const created = await call(1, "create", { text });
  expect(created).toMatchObject({ ok: true });
  const read = await call(2, "read", { id });
  expect(read).toMatchObject({ ok: true, result: { text } });
  expect(readdirSync(vaultDir).some((f) => f.endsWith(".md"))).toBe(true);

  const bad = await call(3, "readForeign", { path: "C:/Windows/win.ini" });
  expect(bad).toMatchObject({ ok: false, error: { code: "bad-params" } });
  const host = await call(4, "$hello", {});
  expect(host).toMatchObject({ ok: false, error: { code: "unknown-method" } });
});

test("killing the sidecar fails nothing silently, announces the link and recovers", async () => {
  await page.evaluate(() => {
    const d = (globalThis as unknown as { postapadDesktop: Desktop }).postapadDesktop;
    (globalThis as unknown as { __links: unknown[] }).__links = [];
    d.backend.onFrame((f) => {
      if (f.t === "link") (globalThis as unknown as { __links: unknown[] }).__links.push(f);
    });
  });
  const pid = await app.evaluate(() => process.pid);
  if (process.platform === "win32") {
    execFileSync("powershell.exe", [
      "-NoProfile",
      "-Command",
      `Get-CimInstance Win32_Process -Filter "ParentProcessId=${String(pid)} AND Name='postapad.exe'" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`,
    ]);
  } else {
    // -x matches the process name exactly: a command-line match would also hit Electron helpers whose arguments contain the repo path.
    execFileSync("pkill", ["-9", "-P", String(pid), "-x", "postapad"]);
  }
  await page.waitForFunction(
    () => ((globalThis as unknown as { __links: { state: string }[] }).__links ?? []).length >= 2,
    undefined,
    { timeout: 30_000 },
  );
  const links = await page.evaluate(
    () => (globalThis as unknown as { __links: unknown[] }).__links,
  );
  expect(links).toEqual([
    { t: "link", state: "down", epoch: 1 },
    { t: "link", state: "up", epoch: 2 },
  ]);
  const again = await call(10, "list", { in: "notes" });
  expect(again).toMatchObject({ ok: true });
});

test("each page load gets exactly its own start-up AI declaration, also after a reload", async () => {
  // The page declares its AI origins at start-up (none here: AI is off). A later declaration must be refused as
  // already made; "not-started" would mean main missed the page's boot message and the declaration was lost.
  const lateDeclare = () =>
    page.evaluate(async () => {
      const d = (
        globalThis as unknown as {
          postapadDesktop: { ai: { declare(o: string[]): Promise<void> } };
        }
      ).postapadDesktop;
      try {
        await d.ai.declare(["https://evil.example.net"]);
        return "ok";
      } catch (err) {
        return /already-declared|not-started|origins/.exec(String(err))?.[0] ?? String(err);
      }
    });
  expect(await lateDeclare()).toBe("already-declared");
  await page.reload();
  await page.waitForSelector("#app *", { timeout: 30_000 });
  expect(await lateDeclare()).toBe("already-declared");
});

test("a page cannot use a window it opened to reach more AI origins than its own", async () => {
  // The main page declared no AI origin (AI is off). It opens an app window, scripts it as early as it can, and also
  // tries to send it to an app file without the app's code: the popup never gets an origin the opener lacks.
  const result = await page.evaluate(async () => {
    type Ai = {
      declare(o: string[]): Promise<void>;
      configure(id: string, base: string): Promise<void>;
    };
    const w = globalThis.open("/?view=note", "", "popup=yes,width=420,height=320");
    if (!w) return { opened: false, early: "", afterNav: "", path: "" };
    const ai = async (): Promise<Ai | null> => {
      for (let i = 0; i < 400; i++) {
        try {
          const d = (w as unknown as { postapadDesktop?: { ai?: Ai } }).postapadDesktop;
          if (w.location.pathname === "/" && d?.ai) return d.ai;
        } catch {
          /* not readable yet */
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      return null;
    };
    const attempt = async (): Promise<string> => {
      const d = await ai();
      if (!d) return "no-api";
      await d.declare(["https://evil.example.net"]).catch(() => undefined);
      return d.configure("p", "https://evil.example.net/v1").then(
        () => "admitted",
        (err: unknown) => (/not-admitted/.test(String(err)) ? "not-admitted" : String(err)),
      );
    };
    const early = await attempt();
    w.location.href = "/font-licenses.txt";
    await new Promise((r) => setTimeout(r, 500));
    const afterNav = await attempt();
    const path = w.location.pathname;
    w.close();
    return { opened: true, early, afterNav, path };
  });
  expect(result).toEqual({
    opened: true,
    early: "not-admitted",
    afterNav: "not-admitted",
    path: "/",
  });
});

test("an app window cannot be reloaded onto an app file through the history", async () => {
  // pushState can give a page another path without a navigation; a reload (or a history step) then asks main for that
  // path as a document. Main refuses it as a network error, so no app-origin page without the app's code gets the API.
  const [popup] = await Promise.all([
    app.waitForEvent("window"),
    page.evaluate(() => void globalThis.open("/?view=note", "", "popup=yes,width=420,height=320")),
  ]);
  await popup.waitForLoadState("domcontentloaded");
  await popup.evaluate(() => {
    history.pushState(null, "", "/font-licenses.txt");
  });
  await popup.reload().catch(() => undefined);
  const hasApi = await popup
    .evaluate(() => location.protocol === "app:" && "postapadDesktop" in globalThis)
    .catch(() => false);
  expect(hasApi).toBe(false);
  await popup.close();
});
