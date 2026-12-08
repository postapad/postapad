import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startFakeWebHost, type FakeWebHost } from "./support/fake-web-host";

// Signed web-layer updates of the desktop app against a local fake host: check, download, reload, restart,
// and every refusal. Releases are made by scripts/make-test-release.mjs and signed with the test keys, which an
// unpackaged app trusts only with POSTAPAD_WEB_TEST_KEYS=1. Needs the web build copied into the app
// (`npm run build:web`) first.
const appDir = resolve(__dirname, "..");
const makeRelease = join(appDir, "scripts", "make-test-release.mjs");
const keyA = join(appDir, "test", "fixtures", "web-test-a.pem");
/** sha256 of every file of the web build inside the installer (what a download can skip). */
function embeddedHashes(): string[] {
  const walk = (d: string): string[] =>
    readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)],
    );
  return walk(join(appDir, "dist", "web")).map((p) =>
    createHash("sha256").update(readFileSync(p)).digest("hex"),
  );
}

interface Running {
  app: ElectronApplication;
  page: Page;
}
interface LayerState {
  state: string;
  code?: string;
  downloadBytes?: number;
  downloadFiles?: number;
  version?: string;
  running: { version: string; source: string };
  rolledBack?: { from: string; to: string };
}

const editor = (page: Page) => page.locator(".editor-host .cm-content");
const versionOf = (page: Page) =>
  page.evaluate(
    () => document.querySelector<HTMLMetaElement>('meta[name="postapad-version"]')?.content ?? "",
  );
/** Page version, or "" while the page is navigating or has no app. */
const versionSoon = async (page: Page): Promise<string> => {
  try {
    return await versionOf(page);
  } catch {
    return "";
  }
};
const layerState = (page: Page) =>
  page.evaluate(
    () =>
      (
        window as unknown as { postapadDesktop: { webLayer: { state(): Promise<unknown> } } }
      ).postapadDesktop.webLayer.state() as Promise<unknown>,
  ) as Promise<LayerState>;

test.describe("signed web-layer updates", () => {
  let host: FakeWebHost;
  let work = "";
  const rel = (name: string) => join(work, name);
  const blobs = (userData: string) => {
    const dir = join(userData, "web-layer", "blobs");
    return existsSync(dir) ? readdirSync(dir) : [];
  };
  const sessions: Running[] = [];

  function build(name: string, ...args: string[]): string {
    const out = rel(name);
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- spec runs as CommonJS under Playwright
    const { execFileSync } = require("node:child_process") as typeof import("node:child_process");
    execFileSync(process.execPath, [makeRelease, "--out", out, "--key", keyA, ...args], {
      stdio: "pipe",
    });
    return out;
  }

  test.beforeAll(async () => {
    host = await startFakeWebHost();
    work = mkdtempSync(join(tmpdir(), "postapad-e2e-wl-"));
    build("good", "--version", "999.0.0");
    build("tampered", "--version", "999.0.0", "--tamper", "index.html");
    build("old", "--version", "0.0.1");
    build("needs-shell", "--version", "999.0.0", "--min-shell", "99");
    build("broken", "--version", "999.0.0", "--broken-boot");
    // A release signed by a key the app does not trust.
    const stranger = generateKeyPairSync("ed25519");
    const strangerPem = rel("stranger.pem");
    writeFileSync(strangerPem, stranger.privateKey.export({ format: "pem", type: "pkcs8" }));
    build("stranger", "--version", "999.0.0", "--key", strangerPem);
  });

  test.afterAll(async () => {
    for (const s of sessions) await s.app.close().catch(() => undefined);
    await host.close();
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const dirs: string[] = [];
  const temp = (p: string) => {
    const d = mkdtempSync(join(tmpdir(), `postapad-e2e-wl-${p}-`));
    dirs.push(d);
    return d;
  };
  test.afterEach(async () => {
    const testInfo = test.info();
    for (const s of sessions.splice(0)) await s.app.close().catch(() => undefined);
    // A failed test prints the shell's log (event names and ids only, never note text) to show what it chose.
    if (testInfo.status !== testInfo.expectedStatus) {
      for (const d of dirs) {
        const log = join(d, "logs", "main.log");
        if (existsSync(log)) console.log(`--- ${log}\n${readFileSync(log, "utf8")}`);
      }
    }
    for (const d of dirs.splice(0))
      rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    host.serve(null);
    host.requests.length = 0;
    host.gzipped.length = 0;
  });

  async function launch(
    userData: string,
    vault: string,
    env: Record<string, string> = {},
  ): Promise<Running> {
    const app = await electron.launch({
      args: [appDir],
      env: {
        ...(process.env as Record<string, string>),
        POSTAPAD_USER_DATA: userData,
        POSTAPAD_VAULT: vault,
        POSTAPAD_UPDATE_FEED: host.shellFeed,
        POSTAPAD_WEB_FEED: host.webFeed,
        POSTAPAD_WEB_TEST_KEYS: "1",
        POSTAPAD_BOOT_TIMEOUT_MS: "5000",
        ...env,
      },
    });
    const s = { app, page: await app.firstWindow() };
    sessions.push(s);
    await expect(s.page.getByTestId("new-note")).toBeVisible({ timeout: 30_000 });
    return s;
  }
  async function close(s: Running): Promise<void> {
    await s.app.close();
    sessions.splice(sessions.indexOf(s), 1);
  }

  async function openDialog(page: Page): Promise<void> {
    await page.getByRole("menuitem", { name: "Help", exact: true }).click();
    await page.getByRole("menuitem", { name: "Check for updates" }).click();
    await expect(page.getByTestId("update-dialog")).toBeVisible();
  }

  /** Check for the release in `dir`, press Download and wait for "ready". */
  async function download(page: Page, dir: string): Promise<void> {
    host.serve(dir);
    await openDialog(page);
    await expect(page.getByTestId("update-web-download")).toBeVisible({ timeout: 30_000 });
    await page.getByTestId("update-web-download").click();
    await expect(page.getByTestId("update-web-reload")).toBeVisible({ timeout: 60_000 });
  }

  test("nothing is requested at start", async () => {
    const s = await launch(temp("ud"), temp("v"));
    await s.page.waitForTimeout(1500);
    expect(host.requests).toEqual([]);
    expect((await layerState(s.page)).running.source).toBe("embedded");
  });

  test("check, download, reload now and restart keep the new layer", async () => {
    const userData = temp("ud");
    const vault = temp("v");
    const good = rel("good");
    const s = await launch(userData, vault);
    const startVersion = await versionOf(s.page);
    expect(startVersion).not.toBe("999.0.0");

    // A note window next to the main window; both must reload.
    // The new note opens once storage created it; keys sent to the read-only editor before that are dropped.
    await s.page.getByTestId("new-note").click();
    await expect(editor(s.page)).toHaveAttribute("contenteditable", "true", { timeout: 30_000 });
    await editor(s.page).click();
    await expect(editor(s.page)).toBeFocused();
    await s.page.keyboard.type("Typed before the update", { delay: 10 });
    await expect(editor(s.page)).toContainText("Typed before the update");
    const opened = s.app.waitForEvent("window");
    await s.page.getByRole("menuitem", { name: "Window", exact: true }).click();
    await s.page.getByRole("menuitem", { name: "Open note in new window" }).click();
    const second = await opened;
    await expect(second.getByTestId("note-window")).toHaveAttribute("data-state", "ready", {
      timeout: 30_000,
    });

    host.serve(good);
    await openDialog(s.page);
    await expect(s.page.getByTestId("update-web-download")).toBeVisible({ timeout: 30_000 });
    // The offer states the exact bytes and files that are not already in the installer.
    const next = JSON.parse(readFileSync(join(good, "release.json"), "utf8")) as {
      files: Record<string, { sha256: string; size: number }>;
    };
    const have = new Set(embeddedHashes());
    const missing = Object.values(next.files).filter((f) => !have.has(f.sha256));
    const offered = await layerState(s.page);
    expect(offered.state).toBe("available");
    expect(offered.version).toBe("999.0.0");
    expect(offered.downloadFiles).toBe(missing.length);
    expect(offered.downloadBytes).toBe(missing.reduce((n, f) => n + f.size, 0));
    expect(missing.length).toBeGreaterThanOrEqual(2);

    await s.page.getByTestId("update-web-download").click();
    await expect(s.page.getByTestId("update-web-reload")).toBeVisible({ timeout: 60_000 });
    // Only the files the installer lacks crossed the network; the rest were copied from the installer.
    const fetched = host.requests.filter(
      (r) =>
        !r.endsWith("/release.json") && !r.endsWith("/release.json.sig") && r.includes("/web/"),
    );
    expect(fetched).toHaveLength(missing.length);
    // Text files came gzip-encoded, as GitHub Pages sends them (Content-Length = compressed size), and verified.
    expect(host.gzipped).toEqual(expect.arrayContaining(["/web/release.json", "/web/index.html"]));
    expect(blobs(userData).length).toBeGreaterThanOrEqual(missing.length);
    expect(await versionOf(s.page)).toBe(startVersion); // nothing changes before Reload now

    await s.page.getByTestId("update-web-reload").click();
    await expect.poll(() => versionSoon(s.page), { timeout: 30_000 }).toBe("999.0.0");
    await expect.poll(() => versionSoon(second), { timeout: 30_000 }).toBe("999.0.0");
    await expect(s.page.getByTestId("new-note")).toBeVisible({ timeout: 30_000 });
    const st = await layerState(s.page);
    expect(st.running).toMatchObject({ version: "999.0.0", source: "downloaded" });
    // The text typed before the reload was saved.
    const texts = readdirSync(vault)
      .filter((f) => f.endsWith(".md"))
      .map((f) => readFileSync(join(vault, f), "utf8"));
    expect(texts.some((t) => t.includes("Typed before the update"))).toBe(true);

    // Restart: still on the downloaded layer, and it asked the host for nothing.
    host.requests.length = 0;
    await close(s);
    const again = await launch(userData, vault);
    expect(await versionOf(again.page)).toBe("999.0.0");
    expect((await layerState(again.page)).running.source).toBe("downloaded");
    expect(host.requests).toEqual([]);
  });

  test("a blob edited on disk falls back to the installer's layer at the next start", async () => {
    const userData = temp("ud");
    const vault = temp("v");
    const s = await launch(userData, vault);
    const startVersion = await versionOf(s.page);
    await download(s.page, rel("good"));
    await s.page.getByTestId("update-web-reload").click();
    await expect.poll(() => versionSoon(s.page), { timeout: 30_000 }).toBe("999.0.0");
    await expect(s.page.getByTestId("new-note")).toBeVisible({ timeout: 30_000 });
    await close(s);

    // Same size, one byte different: the size check at start passes, hashing the served bytes does not.
    const next = JSON.parse(readFileSync(join(rel("good"), "release.json"), "utf8")) as {
      files: Record<string, { sha256: string }>;
    };
    const blob = join(userData, "web-layer", "blobs", next.files["index.html"]!.sha256);
    const bytes = readFileSync(blob);
    bytes[0] = bytes[0]! ^ 1;
    writeFileSync(blob, bytes);

    const again = await launch(userData, vault);
    await expect.poll(() => versionSoon(again.page), { timeout: 30_000 }).toBe(startVersion);
    expect((await layerState(again.page)).running.source).toBe("embedded");
  });

  test("a release with a bad signature is refused and nothing is written", async () => {
    const userData = temp("ud");
    const s = await launch(userData, temp("v"));
    host.serve(rel("stranger"));
    await openDialog(s.page);
    await expect(s.page.getByTestId("update-status")).toContainText("not signed by Postapad", {
      timeout: 30_000,
    });
    await expect(s.page.getByTestId("update-web-download")).toHaveCount(0);
    expect(blobs(userData)).toEqual([]);
  });

  test("an older release is not offered", async () => {
    const s = await launch(temp("ud"), temp("v"));
    host.serve(rel("old"));
    await openDialog(s.page);
    await expect(s.page.getByTestId("update-status")).toContainText("latest version", {
      timeout: 30_000,
    });
    await expect(s.page.getByTestId("update-web-download")).toHaveCount(0);
    expect(["idle", "none"]).toContain((await layerState(s.page)).state);
  });

  test("a tampered file fails the hash check and the installer's layer stays", async () => {
    const userData = temp("ud");
    const s = await launch(userData, temp("v"));
    const startVersion = await versionOf(s.page);
    host.serve(rel("tampered"));
    await openDialog(s.page);
    await expect(s.page.getByTestId("update-web-download")).toBeVisible({ timeout: 30_000 });
    await s.page.getByTestId("update-web-download").click();
    await expect(s.page.getByTestId("update-status")).toContainText("did not match", {
      timeout: 60_000,
    });
    await expect(s.page.getByTestId("update-web-reload")).toHaveCount(0);
    expect(await versionOf(s.page)).toBe(startVersion);
    expect((await layerState(s.page)).running.source).toBe("embedded");
  });

  test("a release that needs a newer shell is announced, not downloaded", async () => {
    const userData = temp("ud");
    const s = await launch(userData, temp("v"));
    host.serve(rel("needs-shell"));
    await openDialog(s.page);
    await expect(s.page.getByTestId("update-status")).toContainText("needs a newer desktop app", {
      timeout: 30_000,
    });
    await expect(s.page.getByTestId("update-web-download")).toHaveCount(0);
    expect(blobs(userData)).toEqual([]);
    const fileGets = host.requests.filter(
      (r) =>
        r.startsWith("GET /web/") &&
        !r.endsWith("/release.json") &&
        !r.endsWith("/release.json.sig"),
    );
    expect(fileGets).toEqual([]);
  });

  test("a layer that never starts is rolled back and not offered again", async () => {
    const userData = temp("ud");
    const s = await launch(userData, temp("v"));
    const startVersion = await versionOf(s.page);
    await download(s.page, rel("broken"));
    await s.page.getByTestId("update-web-reload").click();
    // First the broken page loads (until then the old page still shows the start version)...
    await expect
      .poll(() => versionSoon(s.page), { timeout: 30_000, intervals: [100] })
      .toBe("999.0.0");
    // ...then it never reports that it started, and the shell goes back within the test timeout.
    await expect
      .poll(() => versionSoon(s.page), { timeout: 45_000, intervals: [500] })
      .toBe(startVersion);
    await expect(s.page.getByTestId("new-note")).toBeVisible({ timeout: 30_000 });
    expect((await layerState(s.page)).running.source).toBe("embedded");

    await openDialog(s.page);
    await expect(s.page.getByTestId("update-web-rolledback")).toContainText("did not start");
    await s.page.getByTestId("update-web-rolledback-ok").click();
    await expect(s.page.getByTestId("update-web-rolledback")).toHaveCount(0);

    // The same release is not offered again.
    await s.page.getByTestId("update-check").click();
    await expect(s.page.getByTestId("update-status")).toContainText("latest version", {
      timeout: 30_000,
    });
    await expect(s.page.getByTestId("update-web-download")).toHaveCount(0);
  });
});
