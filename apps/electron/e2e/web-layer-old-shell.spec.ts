import { _electron as electron, expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startFakeWebHost, type FakeWebHost } from "./support/fake-web-host";
import { openSettingsCategory } from "../../web/e2e/support/settings";

// Cross-shell boot check: this branch's web build, delivered as a signed web-layer update, must boot cleanly on an
// older installer shell (one without the newest desktop bridge members), keep AI closed there and say why.
//
// Set POSTAPAD_OLD_SHELL_DIR to the apps/electron folder of the older shell checkout (built: `npm run build` and
// `npm run build:web` in it; for a worktree, POSTAPAD_BIN must point at a storage binary). The release is made from
// this checkout's dist/web. Without the variable the spec is skipped.
const oldShell = process.env["POSTAPAD_OLD_SHELL_DIR"];
const appDir = resolve(__dirname, "..");
const makeRelease = join(appDir, "scripts", "make-test-release.mjs");
const keyA = join(appDir, "test", "fixtures", "web-test-a.pem");

interface LayerState {
  running: { version: string; source: string };
  rolledBack?: { from: string; to: string };
}

test.skip(!oldShell, "POSTAPAD_OLD_SHELL_DIR is not set");

test.describe("this web build on an older shell", () => {
  let host: FakeWebHost;
  let work = "";

  test.beforeAll(async () => {
    host = await startFakeWebHost();
    work = mkdtempSync(join(tmpdir(), "postapad-e2e-oldshell-"));
    execFileSync(
      process.execPath,
      [makeRelease, "--out", join(work, "next"), "--key", keyA, "--version", "999.0.0"],
      { stdio: "pipe" },
    );
  });
  test.afterAll(async () => {
    await host.close();
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const versionSoon = async (page: Page): Promise<string> => {
    try {
      return await page.evaluate(
        () =>
          document.querySelector<HTMLMetaElement>('meta[name="postapad-version"]')?.content ?? "",
      );
    } catch {
      return "";
    }
  };
  const layerState = (page: Page) =>
    page.evaluate(() =>
      (
        window as unknown as { postapadDesktop: { webLayer: { state(): Promise<unknown> } } }
      ).postapadDesktop.webLayer.state(),
    ) as Promise<LayerState>;

  test("boots after check, download and reload; AI stays closed with an update note", async () => {
    expect(existsSync(join(oldShell!, "dist", "main", "index.cjs")), "old shell is built").toBe(
      true,
    );
    const userData = mkdtempSync(join(tmpdir(), "postapad-e2e-oldshell-ud-"));
    const vault = mkdtempSync(join(tmpdir(), "postapad-e2e-oldshell-v-"));
    const app = await electron.launch({
      args: [oldShell!],
      env: {
        ...(process.env as Record<string, string>),
        POSTAPAD_USER_DATA: userData,
        POSTAPAD_VAULT: vault,
        POSTAPAD_UPDATE_FEED: host.shellFeed,
        POSTAPAD_WEB_FEED: host.webFeed,
        POSTAPAD_WEB_TEST_KEYS: "1",
        POSTAPAD_BOOT_TIMEOUT_MS: "5000",
      },
    });
    try {
      const page = await app.firstWindow();
      const problems: string[] = [];
      page.on("pageerror", (e) => problems.push(`pageerror: ${String(e)}`));
      page.on("console", (m) => {
        if (m.type() === "error") problems.push(`console: ${m.text()}`);
      });
      await expect(page.getByTestId("new-note")).toBeVisible({ timeout: 30_000 });
      const shellVersion = await versionSoon(page);
      expect(shellVersion).not.toBe("999.0.0");
      expect(
        await page.evaluate(
          () => "ai" in (window as never as { postapadDesktop: object }).postapadDesktop,
        ),
      ).toBe(false);

      host.serve(join(work, "next"));
      await page.getByRole("menuitem", { name: "Help", exact: true }).click();
      await page.getByRole("menuitem", { name: "Check for updates" }).click();
      await expect(page.getByTestId("update-web-download")).toBeVisible({ timeout: 30_000 });
      await page.getByTestId("update-web-download").click();
      await expect(page.getByTestId("update-web-reload")).toBeVisible({ timeout: 60_000 });
      await page.getByTestId("update-web-reload").click();
      await expect.poll(() => versionSoon(page), { timeout: 30_000 }).toBe("999.0.0");
      await expect(page.getByTestId("new-note")).toBeVisible({ timeout: 30_000 });
      problems.length = 0; // errors of the old page while it was torn down do not count

      // Outlast the boot watchdog: a layer that did not report "booted" would be rolled back by now.
      await page.waitForTimeout(8_000);
      expect(await versionSoon(page)).toBe("999.0.0");
      const st = await layerState(page);
      expect(st.running).toMatchObject({ version: "999.0.0", source: "downloaded" });
      expect(st.rolledBack).toBeUndefined();

      // No AI surface: no AI menu, no AI command in the palette.
      await expect(page.getByRole("menuitem", { name: "AI", exact: true })).toHaveCount(0);
      await page.keyboard.press("ControlOrMeta+Shift+P");
      const palette = page.getByRole("dialog");
      await palette.getByRole("combobox").fill("AI");
      await page.waitForTimeout(300);
      await expect(
        palette.getByRole("option", { name: /Ask AI|AI panel|Organize|Restyle|Find links|Beamer/ }),
      ).toHaveCount(0);
      await palette.getByRole("combobox").fill("settings");
      await page.keyboard.press("Enter");
      await openSettingsCategory(page, "ai");
      await expect(page.getByTestId("settings-ai-update")).toBeVisible();
      await expect(page.getByTestId("settings-ai-update")).toContainText("Update the desktop app");
      expect(problems).toEqual([]);
    } finally {
      await app.close().catch(() => undefined);
      rmSync(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      rmSync(vault, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });
});
