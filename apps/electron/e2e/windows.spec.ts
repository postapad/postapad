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

// Note windows, the per-note lock, keep on top and Check vault in the desktop app.
const appDir = resolve(__dirname, "..");
const editor = (page: Page) => page.locator(".editor-host .cm-content");

test.describe("windows", () => {
  let userData = "";
  let vault = "";
  let app: ElectronApplication;
  let main: Page;
  const errors: string[] = [];

  test.beforeAll(async () => {
    userData = mkdtempSync(join(tmpdir(), "postapad-e2e-ud-"));
    vault = mkdtempSync(join(tmpdir(), "postapad-e2e-notes-"));
    app = await electron.launch({
      args: [appDir],
      env: {
        ...(process.env as Record<string, string>),
        POSTAPAD_USER_DATA: userData,
        POSTAPAD_VAULT: vault,
      },
    });
    main = await app.firstWindow();
    main.on("pageerror", (e) => errors.push(String(e)));
    await expect(main.getByTestId("new-note")).toBeVisible({ timeout: 30_000 });
    await main.getByTestId("new-note").click();
    await editor(main).click();
    await main.keyboard.type("# Window note", { delay: 20 });
    await expect(main.getByTestId("saved-indicator").or(editor(main))).toBeVisible();
  });

  test.afterAll(async () => {
    await app.close();
    rmSync(userData, { recursive: true, force: true });
    rmSync(vault, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  test("the menubar is the title bar on Windows and every window can be dragged", async () => {
    const info = await main.evaluate(() => ({
      overlay: document.documentElement.dataset.overlay === "1",
      rect:
        (navigator as { windowControlsOverlay?: { visible: boolean } }).windowControlsOverlay
          ?.visible ?? null,
      bar: getComputedStyle(document.querySelector(".menubar-wrap")!).getPropertyValue(
        "-webkit-app-region",
      ),
    }));
    if (process.platform === "win32") {
      expect(info.overlay).toBe(true);
      expect(info.bar).toBe("drag");
    } else {
      expect(info.overlay).toBe(false);
    }
  });

  // Before the note window test: right after a window closes, Windows may refuse to pin the main window for a moment.
  test("Keep window on top in the Window menu pins the main window", async () => {
    await main.getByRole("menuitem", { name: "Window", exact: true }).click();
    await main.getByRole("menuitemcheckbox", { name: "Keep window on top" }).click();
    await expect
      .poll(() =>
        app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().some((w) => w.isAlwaysOnTop()),
        ),
      )
      .toBe(true);
    await main.getByRole("menuitem", { name: "Window", exact: true }).click();
    await main.getByRole("menuitemcheckbox", { name: "Keep window on top" }).click();
    await expect
      .poll(() =>
        app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().some((w) => w.isAlwaysOnTop()),
        ),
      )
      .toBe(false);
  });

  test("Open note in new window opens a second window that holds the note's lock", async () => {
    const opened = app.waitForEvent("window");
    await main.getByRole("menuitem", { name: "Window", exact: true }).click();
    await main.getByRole("menuitem", { name: "Open note in new window" }).click();
    const second = await opened;
    second.on("pageerror", (e) => errors.push(String(e)));
    await expect(second.getByTestId("note-window")).toHaveAttribute("data-state", "ready", {
      timeout: 30_000,
    });
    await expect(second.getByTestId("win-title")).toContainText("Window note");
    // The second window runs under the same security rules as the first.
    const rules = await app.evaluate(async ({ BrowserWindow }) =>
      Promise.all(
        BrowserWindow.getAllWindows().map((w) =>
          w.webContents.executeJavaScript(
            "({ api: typeof window.postapadDesktop, node: typeof process, url: location.origin })",
          ),
        ),
      ),
    );
    expect(rules).toHaveLength(2);
    for (const r of rules)
      expect(r).toEqual({ api: "object", node: "undefined", url: "app://postapad" });
    // The per-note Web Lock is held by the new window; the main page sees it.
    const held = await main.evaluate(async () =>
      ((await navigator.locks.query()).held ?? []).map((l) => l.name ?? ""),
    );
    expect(held.some((n) => n.startsWith("postapad:note-"))).toBe(true);
    // Its title bar is a drag region.
    expect(
      await second
        .getByTestId("win-bar")
        .evaluate((el) => getComputedStyle(el).getPropertyValue("-webkit-app-region")),
    ).toBe("drag");

    // Keep on top is the window itself staying above the others.
    await second.getByTestId("win-keep-on-top").click();
    await expect(second.getByTestId("win-keep-on-top")).toHaveAttribute("aria-pressed", "true");
    const flags = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().map((w) => w.isAlwaysOnTop()),
    );
    expect(flags.filter(Boolean)).toHaveLength(1);
    await second.getByTestId("win-keep-on-top").click();
    await expect(second.getByTestId("win-keep-on-top")).toHaveAttribute("aria-pressed", "false");

    // Closing the window gives the lock back to the main window, which still shows the note: it takes the note
    // when it is in the front (a window in the background waits until it gets the focus).
    await second.getByTestId("win-close").click();
    await expect
      .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length))
      .toBe(1);
    if (!(await main.evaluate(() => document.hasFocus())))
      await app.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0]?.focus();
      });
    await expect(editor(main)).toContainText("Window note");
    await expect(editor(main)).toHaveAttribute("contenteditable", "true");
    const heldAfter = await main.evaluate(async () =>
      ((await navigator.locks.query()).held ?? []).filter((l) =>
        (l.name ?? "").startsWith("postapad:note-"),
      ),
    );
    expect(heldAfter).toHaveLength(1);
  });

  test("Check vault reports a clean vault", async () => {
    await main.getByRole("menuitem", { name: "File", exact: true }).click();
    await main.getByRole("menuitem", { name: "Check vault…" }).click();
    await expect(main.getByTestId("check-dialog")).toBeVisible();
    await expect(main.getByTestId("check-summary")).toContainText("No problems found", {
      timeout: 20_000,
    });
    await main.getByTestId("check-close").click();
    await expect(main.getByTestId("check-dialog")).toBeHidden();
  });

  test("no page errors", () => {
    expect(errors).toEqual([]);
  });
});
