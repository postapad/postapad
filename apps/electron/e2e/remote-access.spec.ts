// Remote access: the desktop app turns on the embedded server of its vault from Settings (loopback only), creates an
// invite there, and a plain browser page running the web build joins with it and edits the same vault through the
// remote backend while the desktop edits it too. Needs the storage engine built with the server
// (`cargo build -p postapad-cli --features server`) and the web build made with VITE_E2E=1.
//
// The browser is a second, bare Electron process (Electron's own Chromium with no shell, no preload and its own
// profile), so the suite needs no extra browser download; the page is served over loopback http like a local copy
// of the web app.
import { _electron as electron, type ElectronApplication, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, normalize, resolve, sep } from "node:path";
import { appDir, expect, readAll, test, type Desktop } from "./support/desktop";
import { openSettingsCategory } from "../../web/e2e/support/settings";

test.use({ actionTimeout: 15_000 });
test.setTimeout(120_000);

const webDist = resolve(appDir, "..", "web", "dist");

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/** Serves the web build on a loopback port (like `vite preview`). */
async function serveWeb(): Promise<{ url: string; server: Server }> {
  const root = resolve(webDist);
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
    let file = resolve(join(root, normalize(path === "/" ? "index.html" : path)));
    if (!file.startsWith(root + sep)) {
      res.writeHead(404).end();
      return;
    }
    if (!existsSync(file) || statSync(file).isDirectory()) file = join(root, "index.html");
    res.writeHead(200, {
      "content-type": TYPES[extname(file)] ?? "application/octet-stream",
      "cache-control": "no-store",
    });
    res.end(readFileSync(file));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`, server };
}

/** A port that was free a moment ago (the embedded server is told to listen on it). */
async function freePort(): Promise<number> {
  const s = createTcpServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

interface Browser {
  app: ElectronApplication;
  page: Page;
  dir: string;
}

/** A bare Chromium window on `url` with its own empty profile. */
async function openBrowser(url: string): Promise<Browser> {
  const dir = mkdtempSync(join(tmpdir(), "postapad-e2e-browser-"));
  const main = join(dir, "main.cjs");
  writeFileSync(
    main,
    [
      'const { app, BrowserWindow } = require("electron");',
      'app.setPath("userData", process.env.BROWSER_PROFILE);',
      "app.whenReady().then(() => {",
      "  const win = new BrowserWindow({ width: 1000, height: 700, webPreferences: { sandbox: true, contextIsolation: true } });",
      "  void win.loadURL(process.env.BROWSER_URL);",
      "});",
      'app.on("window-all-closed", () => app.quit());',
    ].join("\n"),
  );
  const app = await electron.launch({
    args: [main],
    env: {
      ...(process.env as Record<string, string>),
      BROWSER_URL: url,
      BROWSER_PROFILE: join(dir, "profile"),
    },
  });
  const page = await app.firstWindow();
  return { app, page, dir };
}

interface RemoteHook {
  addServer(url: string): { result: string; reload: boolean };
  join(url: string, code: string, fingerprint: string, name: string): Promise<string[]>;
  open(vault: string): Promise<void>;
  create(title: string, body: string): Promise<string>;
  text(id: string): Promise<string>;
  setText(id: string, text: string): Promise<void>;
  ids(): Promise<string[]>;
  external(): string[];
}

/** Runs a function of the browser page's remote-vault test hook. */
function remote<T, A>(page: Page, fn: (h: RemoteHook, a: A) => T | Promise<T>, arg: A): Promise<T> {
  return page.evaluate(
    `(${fn.toString()})(globalThis.__postapadRemoteTest, ${JSON.stringify(arg)})`,
  ) as Promise<T>;
}

async function hookReady(page: Page): Promise<void> {
  await page.waitForFunction(() => "__postapadRemoteTest" in globalThis, undefined, {
    timeout: 30_000,
  });
}

async function openRemoteSettings(d: Desktop): Promise<void> {
  await d.page.getByRole("menuitem", { name: "File", exact: true }).click();
  await d.page.getByTestId("cmd-app.settings").click();
  await openSettingsCategory(d.page, "remote");
  await expect(d.page.getByTestId("settings-remote")).toBeVisible();
}

test("a browser joins the desktop's vault with an invite and both sides edit it", async ({
  desktop: d,
}) => {
  expect(existsSync(join(webDist, "index.html")), "the web build").toBe(true);
  const port = await freePort();
  const web = await serveWeb();
  let browser: Browser | null = null;
  try {
    // Off by default: nothing listens until the user turns it on.
    const before = await d.page.evaluate(() =>
      (
        window as unknown as {
          postapadDesktop: {
            remoteAccess: { state(): Promise<{ running: boolean; available: boolean }> };
          };
        }
      ).postapadDesktop.remoteAccess.state(),
    );
    expect(before.available, "the storage engine is built with the server").toBe(true);
    expect(before.running).toBe(false);

    // Settings > Remote access: this computer only, a free port, on.
    await openRemoteSettings(d);
    await expect(d.page.getByTestId("remote-bind")).toHaveValue("loopback");
    await d.page.getByTestId("remote-port").fill(String(port));
    // The checkbox follows what main reports, so it flips only once the server runs: click, then wait (not check()).
    await d.page.getByTestId("remote-on").click();
    await expect(d.page.getByTestId("remote-on")).toBeChecked();
    await expect(d.page.getByTestId("remote-address")).toHaveText(`127.0.0.1:${String(port)}`);
    const fingerprint =
      (await d.page.getByTestId("remote-fingerprint").textContent())?.trim() ?? "";
    expect(fingerprint).not.toBe("");
    // A loopback bind never asks (no OS question was recorded).
    expect(existsSync(join(d.userData, "test-confirm.jsonl"))).toBe(false);

    // An invite for an editor; the code is shown once.
    await d.page.getByTestId("remote-invite-create").click();
    const code = (await d.page.getByTestId("remote-invite-code").textContent())?.trim() ?? "";
    expect(code).not.toBe("");
    await expect(d.page.getByTestId("remote-invite-row")).toHaveCount(1);

    // The browser adds the server, reloads so its connect policy admits it, joins and opens the vault.
    const server = `http://127.0.0.1:${String(port)}`;
    browser = await openBrowser(web.url);
    const b = browser.page;
    await hookReady(b);
    const added = await remote(b, (h, url) => h.addServer(url), server);
    expect(added.result).toBe("added");
    if (added.reload) {
      await b.reload();
      await hookReady(b);
    }
    const vaults = await remote(b, (h, a) => h.join(a.server, a.code, a.fingerprint, "Browser"), {
      server,
      code,
      fingerprint,
    });
    expect(vaults).toHaveLength(1);
    await remote(b, (h, v) => h.open(v), vaults[0]!);

    // The desktop lists the device that joined.
    await d.page.getByTestId("remote-members-refresh").click();
    await expect(d.page.getByTestId("remote-member-row")).toHaveCount(1);
    await d.page.keyboard.press("Escape");

    // Browser → desktop: a note created remotely appears in the desktop's list and on disk.
    const id = await remote(b, (h, a) => h.create(a.title, a.body), {
      title: "From the browser",
      body: "typed far away",
    });
    await expect.poll(() => d.hook((h) => h.ids()), { timeout: 15_000 }).toContain(id);
    await expect.poll(() => d.hook((h, i) => h.text(i), id)).toContain("typed far away");
    await expect.poll(() => readAll(d.vault).some((t) => t.includes("typed far away"))).toBe(true);

    // Desktop → browser: the desktop's edit reaches the remote vault, as someone else's change.
    await d.hook((h, i) => h.setBody(i, "# From the browser\n\nanswered on the desktop\n"), id);
    await expect
      .poll(() => remote(b, (h, i) => h.text(i), id), { timeout: 15_000 })
      .toContain("answered on the desktop");
    await expect.poll(() => remote(b, (h) => h.external(), null)).toContain(id);

    // Browser again, on the desktop's latest text: no conflict, and the desktop sees it.
    const latest = await remote(b, (h, i) => h.text(i), id);
    await remote(b, (h, a) => h.setText(a.id, a.text), {
      id,
      text: latest.replace("answered on the desktop", "and back again"),
    });
    await expect
      .poll(() => d.hook((h, i) => h.text(i), id), { timeout: 15_000 })
      .toContain("and back again");

    // Turning it off keeps every edit on disk and closes the port.
    const after = await d.page.evaluate(() =>
      (
        window as unknown as {
          postapadDesktop: { remoteAccess: { stop(): Promise<{ running: boolean }> } };
        }
      ).postapadDesktop.remoteAccess.stop(),
    );
    expect(after.running).toBe(false);
    expect(readAll(d.vault).some((t) => t.includes("and back again"))).toBe(true);
    // The server's data (its keys among it) lives in user data, never in the vault.
    expect(existsSync(join(d.userData, "remote-access"))).toBe(true);
    expect(existsSync(join(d.vault, "keys"))).toBe(false);
  } finally {
    if (browser) {
      await browser.app.close().catch(() => undefined);
      rmSync(browser.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
    await new Promise<void>((r) => web.server.close(() => r()));
  }
});

test("a wider bind asks first, and a no leaves nothing listening", async ({ desktop: d }) => {
  // An automated run never shows main's OS question: it is logged and answered with its safe button (no).
  const port = await freePort();
  const state = await d.page.evaluate(
    (p) =>
      (
        window as unknown as {
          postapadDesktop: {
            remoteAccess: {
              start(c: {
                bind: string;
                port: number;
              }): Promise<{ running: boolean; error: string | null }>;
            };
          };
        }
      ).postapadDesktop.remoteAccess.start({ bind: "lan", port: p }),
    port,
  );
  expect(state.running).toBe(false);
  expect(state.error).toBe("declined");
  // Nothing was remembered as on, so the next start does not listen either.
  const stored = existsSync(join(d.userData, "remote-access.json"))
    ? (JSON.parse(readFileSync(join(d.userData, "remote-access.json"), "utf8")) as Record<
        string,
        { enabled: boolean }
      >)
    : {};
  expect(Object.values(stored).some((v) => v.enabled)).toBe(false);
});
