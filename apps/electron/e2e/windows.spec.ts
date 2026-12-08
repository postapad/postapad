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
    // Type only once the editor of the new note is mounted and has the focus: keys sent earlier are dropped (the
    // title once came out as "dow note"). No sleep; the focus is the ready condition.
    await editor(main).click();
    await expect(editor(main)).toBeFocused();
    await main.keyboard.type("# Window note", { delay: 20 });
    await expect(editor(main)).toContainText("# Window note");
  });

  test.afterAll(async () => {
    await app.close();
    rmSync(userData, { recursive: true, force: true });
    rmSync(vault, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  test("the menubar is the title bar on Windows and every window can be dragged", async () => {
    // The shell marks the page when it has set up the title-bar overlay; wait for that state, then read the rest.
    if (process.platform === "win32") {
      await expect(main.locator("html")).toHaveAttribute("data-overlay", "1");
      await expect
        .poll(() =>
          main.evaluate(() =>
            getComputedStyle(document.querySelector(".menubar-wrap")!).getPropertyValue(
              "-webkit-app-region",
            ),
          ),
        )
        .toBe("drag");
    } else {
      await expect(main.locator("html")).not.toHaveAttribute("data-overlay", "1");
    }
  });

  // Before the note window test: right after a window closes, Windows may refuse to pin the main window for a moment.
  test("Keep window on top in the Window menu pins the main window", async () => {
    const keepOnTop = main.getByRole("menuitemcheckbox", { name: "Keep window on top" });
    await main.getByRole("menuitem", { name: "Window", exact: true }).click();
    await keepOnTop.click();
    await expect
      .poll(() =>
        app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().some((w) => w.isAlwaysOnTop()),
        ),
      )
      .toBe(true);
    // The menu shows the new state too (the page has the shell's answer) before it is toggled back.
    await main.getByRole("menuitem", { name: "Window", exact: true }).click();
    await expect(keepOnTop).toBeChecked();
    await keepOnTop.click();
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

  test("the AI panel opens in its own window and docks back when that window closes", async () => {
    // Turn AI on (a provider is enough for the panel; nothing is sent) and load the page again.
    await main.evaluate(() => {
      const k = "postapad:settings";
      const cur = JSON.parse(localStorage.getItem(k) ?? "{}") as Record<string, unknown>;
      const provider = {
        id: "p1",
        name: "Fake",
        kind: "openai-compatible",
        baseUrl: "https://llm.example.test/v1",
        model: "m",
      };
      localStorage.setItem(
        k,
        JSON.stringify({
          ...cur,
          ai: { enabled: true, providers: [provider], defaultProvider: "p1" },
        }),
      );
    });
    await main.reload();
    await expect(main.getByTestId("new-note")).toBeVisible({ timeout: 30_000 });
    await expect(main.getByTestId("menu-ai")).toBeVisible();

    const opened = app.waitForEvent("window");
    await main.getByTestId("menu-ai").click();
    await main.getByRole("menuitemcheckbox", { name: "AI panel in a separate window" }).click();
    const panel = await opened;
    panel.on("pageerror", (e) => errors.push(String(e)));
    await expect(panel.getByTestId("ai-window")).toHaveAttribute("data-state", "live", {
      timeout: 30_000,
    });
    await expect(main.getByTestId("ai-panel")).toHaveCount(0);
    // Same security rules as every window, and a title bar that drags the window.
    expect(await panel.evaluate(() => ({ node: typeof process, url: location.origin }))).toEqual({
      node: "undefined",
      url: "app://postapad",
    });
    expect(
      await panel
        .getByTestId("win-bar")
        .evaluate((el) => getComputedStyle(el).getPropertyValue("-webkit-app-region")),
    ).toBe("drag");

    // The click closes the panel's own window, so the click may end with "target closed": that is the outcome.
    const panelClosed = panel.waitForEvent("close");
    await panel
      .getByTestId("ai-attach")
      .click({ noWaitAfter: true })
      .catch((e: unknown) => {
        if (!/closed/i.test(String(e))) throw e;
      });
    await panelClosed;
    await expect
      .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length))
      .toBe(1);
    await expect(main.getByTestId("ai-panel")).toHaveAttribute("data-place", "bottom");
  });

  test("no page errors", () => {
    expect(errors).toEqual([]);
  });
});
