import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Installer update check of the desktop app against a local fake GitHub Releases API. The test feed address is an
// environment override that only an unpackaged app honours. Needs `npm run build` and `npm run build:web` first.
const appDir = resolve(__dirname, "..");
const RELEASE_PAGE = "https://github.com/postapad/postapad/releases";

interface FakeFeed {
  server: Server;
  url: string;
  requests: string[];
  reply: { status: number; body: unknown };
}

async function startFeed(): Promise<FakeFeed> {
  const feed = {
    requests: [] as string[],
    reply: { status: 200, body: [] as unknown },
  } as FakeFeed;
  feed.server = createServer((req, res) => {
    feed.requests.push(
      `${req.method ?? ""} ${req.url ?? ""} ua=${req.headers["user-agent"] ?? ""}`,
    );
    res.writeHead(feed.reply.status, { "content-type": "application/json" });
    res.end(JSON.stringify(feed.reply.body));
  });
  await new Promise<void>((r) => feed.server.listen(0, "127.0.0.1", r));
  const { port } = feed.server.address() as AddressInfo;
  feed.url = `http://127.0.0.1:${port}/repos/postapad/postapad/releases?per_page=30`;
  return feed;
}

const release = (tag: string, body: string) => ({
  tag_name: tag,
  name: tag,
  body,
  draft: false,
  prerelease: false,
  html_url: "https://example.invalid/not-used",
});

test.describe("installer update check", () => {
  let feed: FakeFeed;
  let userData = "";
  let vault = "";
  let app: ElectronApplication;
  let page: Page;
  const errors: string[] = [];

  async function openUpdateDialog(): Promise<void> {
    await page.getByRole("menuitem", { name: "Help", exact: true }).click();
    await page.getByRole("menuitem", { name: "Check for updates" }).click();
    await expect(page.getByTestId("update-dialog")).toBeVisible();
  }

  test.beforeAll(async () => {
    feed = await startFeed();
    userData = mkdtempSync(join(tmpdir(), "postapad-e2e-upd-ud-"));
    vault = mkdtempSync(join(tmpdir(), "postapad-e2e-upd-notes-"));
    app = await electron.launch({
      args: [appDir],
      env: {
        ...(process.env as Record<string, string>),
        POSTAPAD_USER_DATA: userData,
        POSTAPAD_VAULT: vault,
        POSTAPAD_UPDATE_FEED: feed.url,
      },
    });
    // "Download installer" must not start a real browser: record the address instead.
    await app.evaluate(({ shell }) => {
      const opened: string[] = [];
      (globalThis as { __opened?: string[] }).__opened = opened;
      shell.openExternal = (url: string) => {
        opened.push(url);
        return Promise.resolve();
      };
    });
    page = await app.firstWindow();
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });
    await expect(page.getByTestId("new-note")).toBeVisible({ timeout: 30_000 });
  });

  test.afterAll(async () => {
    await app.close();
    await new Promise((r) => feed.server.close(r));
    rmSync(userData, { recursive: true, force: true });
    rmSync(vault, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  test("nothing is requested at start while the setting is off", async () => {
    await page.waitForTimeout(1000);
    expect(feed.requests).toEqual([]);
    await expect(page.getByTestId("update-badge")).toHaveCount(0);
  });

  test("no releases yet: You're up to date", async () => {
    feed.reply = { status: 200, body: [] };
    await openUpdateDialog();
    await expect(page.getByTestId("update-shell-status")).toContainText("Up to date");
    await expect(page.getByTestId("update-shell-latest")).toContainText("Same as current");
    await expect(page.getByTestId("update-shell-current")).toContainText(/\d+\.\d+\.\d+/);
    expect(feed.requests).toHaveLength(1);
    expect(feed.requests[0]).toContain("ua=Postapad-desktop");
    await page.keyboard.press("Escape");
  });

  test("a 404 from the API (no public releases) is also up to date", async () => {
    feed.reply = { status: 404, body: { message: "Not Found" } };
    await openUpdateDialog();
    await expect(page.getByTestId("update-shell-status")).toContainText("Up to date");
    await page.keyboard.press("Escape");
  });

  test("the dialog has the web section on top and the installer section below it", async () => {
    feed.reply = { status: 200, body: [] };
    await openUpdateDialog();
    const web = page.getByTestId("update-card");
    const shell = page.getByTestId("update-shell");
    await expect(web).toBeVisible();
    await expect(shell).toBeVisible();
    const [w, s] = await Promise.all([web.boundingBox(), shell.boundingBox()]);
    expect(w!.y).toBeLessThan(s!.y);
    for (const id of ["current", "latest", "status", "action"])
      await expect(page.getByTestId(`update-shell-${id}`)).toBeVisible();
    await expect(page.getByTestId("update-meta")).toContainText("installer is checked only");
    // The web layer comes with the installer: it shows what runs, never "not available" or a web check.
    await expect(page.getByTestId("update-status")).toContainText(
      "updated together with the desktop app",
    );
    await expect(page.getByTestId("update-row-status")).toContainText("Updated with the app");
    await expect(page.getByTestId("update-versions")).toContainText(/\d+\.\d+\.\d+ · [0-9a-f]{7}/);
    await expect(page.getByTestId("update-row-size")).toContainText(/\d+(\.\d)? (MB|KB)/);
    await expect(page.getByTestId("update-row-progress")).toHaveCount(0);
    await expect(page.getByTestId("update-dialog")).not.toContainText("not available");
    // The check answered, so the time of the last check is shown.
    await expect(page.getByTestId("update-last-checked")).not.toContainText("not yet");
    await page.keyboard.press("Escape");
  });

  test("a malformed answer is reported, with the releases page offered", async () => {
    feed.reply = { status: 200, body: { unexpected: true } };
    await openUpdateDialog();
    await expect(page.getByTestId("update-shell-error")).toContainText(
      "Could not check for updates",
    );
    await expect(page.getByTestId("update-shell-status")).toContainText("Error");
    await page.getByTestId("update-releases").click();
    await expect
      .poll(() => app.evaluate(() => (globalThis as { __opened?: string[] }).__opened ?? []))
      .toEqual([RELEASE_PAGE]);
    await page.keyboard.press("Escape");
  });

  test("a newer release shows its notes as text; Download installer opens its Release page", async () => {
    feed.reply = {
      status: 200,
      body: [
        release("v99.0.0-beta.1", "pre-release, skipped"),
        release("web-v99.0.0", "other release line, skipped"),
        release("v98.1.0", "Faster start <b>not bold</b>"),
        release("v0.0.0", "same or older, never offered"),
      ],
    };
    await openUpdateDialog();
    const shell = page.getByTestId("update-shell");
    await expect(shell.getByTestId("update-shell-latest")).toContainText("98.1.0");
    await expect(shell.getByTestId("update-notes")).toContainText("Faster start <b>not bold</b>");
    await expect(shell.getByTestId("update-notes").locator("b")).toHaveCount(0);
    await page.getByTestId("update-download").click();
    await expect
      .poll(() => app.evaluate(() => (globalThis as { __opened?: string[] }).__opened ?? []))
      .toEqual([RELEASE_PAGE, `${RELEASE_PAGE}/tag/v98.1.0`]);
    await page.getByTestId("update-close").click();
    await expect(page.getByTestId("update-badge")).toBeVisible();
  });

  test("the opt-in setting checks at the next start", async () => {
    await page.getByRole("menuitem", { name: "File", exact: true }).click();
    await page.getByTestId("cmd-app.settings").click();
    const toggle = page.getByTestId("settings-check-updates");
    await expect(toggle).not.toBeChecked();
    await toggle.check();
    await page.keyboard.press("Escape");
    await app.close();

    feed.requests.length = 0;
    feed.reply = { status: 200, body: [release("v98.2.0", "Next")] };
    app = await electron.launch({
      args: [appDir],
      env: {
        ...(process.env as Record<string, string>),
        POSTAPAD_USER_DATA: userData,
        POSTAPAD_VAULT: vault,
        POSTAPAD_UPDATE_FEED: feed.url,
      },
    });
    page = await app.firstWindow();
    await expect(page.getByTestId("new-note")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("update-badge")).toBeVisible();
    expect(feed.requests).toHaveLength(1);
    await expect(page.getByTestId("update-dialog")).toBeHidden();
  });

  test("no page errors", () => {
    expect(errors).toEqual([]);
  });
});
