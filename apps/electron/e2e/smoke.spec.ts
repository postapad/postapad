import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Needs `npm run build` and `npm run build:web` first (the test:e2e:electron script does both).
const appDir = resolve(__dirname, "..");

let userData = "";
let app: ElectronApplication;
let page: Page;
const consoleErrors: string[] = [];
let loadErrors: string[] = [];

test.beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), "postapad-e2e-"));
  app = await electron.launch({
    args: [appDir],
    env: { ...process.env, POSTAPAD_USER_DATA: userData },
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
  expect(res.nosniff).toBe("nosniff");
  const sw = await page.evaluate(async () => (await fetch("/sw.js")).status);
  expect(sw).toBe(404);
  const bad = await page.evaluate(async () => (await fetch("/a%5cb")).status);
  expect(bad).toBe(400);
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
      shellApi: d.shellApi,
    };
  });
  expect(r.require).toBe("undefined");
  expect(r.process).toBe("undefined");
  expect(r.ipc).toBe("undefined");
  expect(r.frozen).toBe(true);
  expect(r.keys).toEqual(
    [
      "backend",
      "files",
      "info",
      "openExternal",
      "os",
      "saveFile",
      "shellApi",
      "update",
      "vault",
    ].sort(),
  );
  expect(r.shellApi).toBe(1);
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
