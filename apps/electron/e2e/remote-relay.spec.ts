// Remote access through the relay: the desktop app (home) pairs with a browser page (guest) through an in-memory relay,
// turns on remote access with "Also reachable through paired devices' relay", invites the guest as an editor, and the guest
// opens the home vault through the relay (no network address), browses it and edits it; the home sees the edit on disk. A
// paired device without an invite is refused ("pairing alone opens nothing"). Needs the storage engine built with the
// server (`cargo build -p postapad-cli --features server`) and the web build made with VITE_E2E=1.
//
// The guest is a second, bare Electron process (Chromium with no shell and its own profile) serving the web build over
// loopback http, as in remote-access.spec.ts. Both pages use the relay in memory from the web suite (fake-relay.ts) with
// the forwarder only (no WebRTC), and each side answers the one "continue through the relay?" question.
import { _electron as electron, type ElectronApplication, type Page } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { type AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, normalize, resolve, sep } from "node:path";
import { FakeRelay, RELAY_URL } from "../../web/e2e/fake-relay";
import { appDir, expect, readAll, test, type Desktop } from "./support/desktop";
import { openSettingsCategory } from "../../web/e2e/support/settings";

test.use({ actionTimeout: 20_000 });
test.setTimeout(240_000);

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

interface Browser {
  app: ElectronApplication;
  page: Page;
  dir: string;
}

async function openBrowser(url: string): Promise<Browser> {
  const dir = mkdtempSync(join(tmpdir(), "postapad-e2e-guest-"));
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
  return { app, page: await app.firstWindow(), dir };
}

interface GuestHook {
  paired(): Promise<{ deviceId: string; name: string }[]>;
  joinHome(deviceId: string, code: string, name: string): Promise<string[]>;
  openHome(deviceId: string, vault: string): Promise<void>;
  create(title: string, body: string): Promise<string>;
  text(id: string): Promise<string>;
  setText(id: string, text: string): Promise<void>;
  ids(): Promise<string[]>;
}

function guest<T, A>(page: Page, fn: (h: GuestHook, a: A) => T | Promise<T>, arg: A): Promise<T> {
  return page.evaluate(
    `(${fn.toString()})(globalThis.__postapadRemoteTest, ${JSON.stringify(arg)})`,
  ) as Promise<T>;
}

/** Relay in the settings of a page (read at start-up) and the forwarder only; the page reloads to take it. */
async function useRelay(
  page: Page,
  relay: FakeRelay,
  extra: Record<string, unknown>,
): Promise<void> {
  await relay.attach(page);
  await page.evaluate(
    ([url, more]) => {
      const k = "postapad:settings";
      const cur = JSON.parse(localStorage.getItem(k) ?? "{}") as Record<string, unknown>;
      const merged: Record<string, unknown> = {
        ...cur,
        share: { relays: [{ url, enabled: true }], receive: false },
      };
      for (const [key, v] of Object.entries(more as Record<string, unknown>)) {
        merged[key] = { ...((merged[key] as object | undefined) ?? {}), ...(v as object) };
      }
      localStorage.setItem(k, JSON.stringify(merged));
    },
    [RELAY_URL, extra] as const,
  );
  await page.reload();
  await page.waitForFunction(() => "__postapadRemoteTest" in globalThis, undefined, {
    timeout: 30_000,
  });
  await page.evaluate(() =>
    (
      globalThis as unknown as { __postapadSessionTest: { disableDirect(): void } }
    ).__postapadSessionTest.disableDirect(),
  );
}

async function openSettingsByPalette(page: Page): Promise<void> {
  await page.keyboard.press("ControlOrMeta+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("settings-dialog")).toBeVisible();
  await openSettingsCategory(page, "sharing");
}

async function pair(a: Page, b: Page): Promise<void> {
  await openSettingsByPalette(a);
  await a.getByTestId("pair-open").click();
  await a.getByTestId("pair-opt-show-code").click();
  await a.getByTestId("pair-gate-connect").click();
  await expect(a.getByTestId("pair-code")).toBeVisible();
  const code = ((await a.getByTestId("pair-code").textContent()) ?? "").trim();
  await openSettingsByPalette(b);
  await b.getByTestId("pair-open").click();
  await b.getByTestId("pair-opt-enter-code").click();
  await b.getByTestId("pair-gate-connect").click();
  await b.getByTestId("pair-code-input").fill(code);
  await b.getByTestId("pair-code-submit").click();
  for (const p of [a, b]) {
    await expect(p.getByTestId("pair-done")).toBeVisible();
    await p.getByTestId("pair-done-close").click();
    await expect(p.getByTestId("device-item-0")).toBeVisible();
    await p.keyboard.press("Escape");
    await expect(p.getByTestId("settings-dialog")).toBeHidden();
  }
}

/** Says yes to every "continue through the relay?" question that shows up on either page until `done` is true. */
async function answerRelayQuestions(pages: Page[], done: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (await done()) return;
    for (const p of pages) {
      const yes = p.getByTestId("session-question-yes-0");
      if (await yes.isVisible().catch(() => false)) await yes.click().catch(() => undefined);
    }
    await pages[0]!.waitForTimeout(500);
  }
  throw new Error("the paired devices did not connect");
}

type RemoteApi = {
  postapadDesktop: {
    remoteAccess: {
      start(c: { bind: string; port: number }): Promise<{ running: boolean }>;
      admin(m: string, p: Record<string, unknown>): Promise<{ ok: boolean; value?: unknown }>;
    };
  };
};

async function homeInvite(d: Desktop, role: "editor" | "viewer"): Promise<string> {
  const r = await d.page.evaluate(
    (rl) =>
      (window as unknown as RemoteApi).postapadDesktop.remoteAccess.admin("invites.create", {
        role: rl,
        ttlMinutes: 10,
      }),
    role,
  );
  expect(r.ok).toBe(true);
  return (r.value as { code: string }).code;
}

test("a paired browser opens the desktop's vault through the relay, edits it, and needs an invite first", async ({
  desktop: d,
}) => {
  expect(existsSync(join(webDist, "index.html")), "the web build").toBe(true);
  const relay = new FakeRelay({ forward: true });
  const web = await serveWeb();
  let browser: Browser | null = null;
  try {
    // Home: relay in the settings, "also reachable through paired devices' relay" on, remote access on (this computer
    // only: the relay is the only way in for the guest).
    await useRelay(d.page, relay, { remoteAccess: { viaRelay: true } });
    const started = await d.page.evaluate(() =>
      (window as unknown as RemoteApi).postapadDesktop.remoteAccess.start({
        bind: "loopback",
        port: 18787,
      }),
    );
    expect(started.running).toBe(true);

    // Guest: a browser page with the same relay.
    browser = await openBrowser(web.url);
    const g = browser.page;
    await g.waitForFunction(() => "__postapadRemoteTest" in globalThis, undefined, {
      timeout: 30_000,
    });
    await useRelay(g, relay, {});
    await pair(d.page, g);

    // Pairing alone opens nothing: no code, no vault.
    const [home] = await guest(g, (h) => h.paired(), null);
    expect(home).toBeDefined();
    const homeId = home!.deviceId;
    const refused = guest(g, (h, a) => h.joinHome(a.id, "", "Guest"), { id: homeId }).catch(
      (e: unknown) => String(e),
    );
    await answerRelayQuestions(
      [d.page, g],
      async () => (await Promise.race([refused, null])) !== null,
    );
    expect(String(await refused)).toMatch(/unknown-device|not a member/i);

    // With the owner's invite the guest becomes an editor of the home vault.
    const code = await homeInvite(d, "editor");
    const joined = guest(g, (h, a) => h.joinHome(a.id, a.code, "Guest"), { id: homeId, code });
    let vaults: string[] | null = null;
    void joined.then((v) => (vaults = v));
    await answerRelayQuestions([d.page, g], () => Promise.resolve(vaults !== null));
    expect(vaults).toHaveLength(1);
    const vault = (vaults as unknown as string[])[0]!;

    // The guest opens the vault through the relay, creates a note: it lands in the home vault on disk.
    const opened = guest(g, (h, a) => h.openHome(a.id, a.vault), { id: homeId, vault });
    let isOpen = false;
    void opened.then(() => (isOpen = true));
    await answerRelayQuestions([d.page, g], () => Promise.resolve(isOpen));
    const id = await guest(g, (h, a) => h.create(a.title, a.body), {
      title: "From far away",
      body: "typed through the relay",
    });
    await expect.poll(() => d.hook((h) => h.ids()), { timeout: 20_000 }).toContain(id);
    await expect
      .poll(() => readAll(d.vault).some((t) => t.includes("typed through the relay")))
      .toBe(true);

    // The home's own edit reaches the guest, and the guest edits on top of it.
    await d.hook((h, i) => h.setBody(i, "# From far away\n\nanswered at home\n"), id);
    await expect
      .poll(() => guest(g, (h, i) => h.text(i), id), { timeout: 20_000 })
      .toContain("answered at home");
    const latest = await guest(g, (h, i) => h.text(i), id);
    await guest(g, (h, a) => h.setText(a.id, a.text), {
      id,
      text: latest.replace("answered at home", "and back through the relay"),
    });
    await expect
      .poll(() => d.hook((h, i) => h.text(i), id), { timeout: 20_000 })
      .toContain("and back through the relay");
    expect(await guest(g, (h) => h.ids(), null)).toContain(id);
  } finally {
    if (browser) {
      await browser.app.close().catch(() => undefined);
      rmSync(browser.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
    await new Promise<void>((r) => web.server.close(() => r()));
  }
});
