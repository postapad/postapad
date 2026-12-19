// Plugin API 1.2 through the real runtime: a plugin's settings page inside Settings > Plugins (opened from its row and by
// the plugin's own `settings.open`), and a plugin view as a top-bar button next to the board button.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { openSettingsCategory } from "./support/settings";

const PLUGIN = String.raw`
export async function activate(port) {
  let next = 1;
  const pending = new Map();
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = next++;
    pending.set(id, { resolve, reject });
    port.postMessage({ id, method, params });
  });
  port.onmessage = (m) => {
    const d = m.data;
    if (d && typeof d.method === "string") {
      if (d.method === "command.run") {
        // A background frame asks for the settings page without any click: the app must decline.
        call("settings.open", {}).then(
          () => call("storage.set", { key: "bg", value: "opened" }),
          (e) => call("storage.set", { key: "bg", value: e && e.code }),
        ).then(() => port.postMessage({ id: d.id, result: {} }));
        return;
      }
      port.postMessage({ id: d.id, result: {} });
      return;
    }
    if (d && typeof d.id === "number" && pending.has(d.id)) {
      const p = pending.get(d.id);
      pending.delete(d.id);
      if ("error" in d) p.reject(d.error); else p.resolve(d.result);
    }
  };
  const hello = await call("plugin.hello", { api: "1.2" });
  const kind = hello.surface.kind;
  if (kind === "view" || kind === "settings") {
    const out = document.createElement("p");
    out.id = "kind";
    out.textContent = "surface:" + kind;
    document.body.append(out);
  }
  if (kind === "view") {
    const b = document.createElement("button");
    b.id = "open-settings";
    b.textContent = "Open settings";
    b.addEventListener("click", () => { call("settings.open", {}); });
    document.body.append(b);
  }
}
`;

interface Hook {
  install(source: string, o?: Record<string, unknown>): Promise<string>;
  enable(id: string): Promise<string>;
  status(id: string): Promise<string>;
  disable(id: string): Promise<boolean>;
  runCommand(id: string, local: string): Promise<void>;
  data(id: string, key: string): Promise<unknown>;
}
type W = { __postapadPlugins: Hook };

async function start(page: Page, icon?: unknown): Promise<string> {
  await page.goto("/");
  await page.getByTestId("menu-help").waitFor();
  await page.waitForFunction(() => !!(window as unknown as Partial<W>).__postapadPlugins);
  const id = await page.evaluate(
    ([src, icon]) =>
      (window as unknown as W).__postapadPlugins.install(src, {
        api: "1.2",
        views: [{ id: "inbox", title: "Probe inbox", placement: ["side"], toolbar: true, icon }],
        settings: { title: "Probe setup" },
        command: "bg",
      }),
    [PLUGIN, icon] as const,
  );
  expect(await page.evaluate((i) => (window as unknown as W).__postapadPlugins.enable(i), id)).toBe(
    "ok",
  );
  await expect
    .poll(() => page.evaluate((i) => (window as unknown as W).__postapadPlugins.status(i), id))
    .toBe("active");
  return id;
}

test("a toolbar view has a top-bar button beside the board button that opens and closes it", async ({
  page,
}) => {
  const id = await start(page);
  const button = page.getByTestId(`plugin-toolbar-plugin.${id}.inbox`);
  await expect(button).toBeVisible();
  await expect(button).toHaveAttribute("aria-label", "Probe inbox");
  await expect(button).toHaveAttribute("aria-pressed", "false");
  const board = page.getByTestId("board-toggle");
  if (await board.isVisible()) {
    const [a, b] = await Promise.all([board.boundingBox(), button.boundingBox()]);
    expect(b!.x).toBeGreaterThan(a!.x);
    expect(Math.abs(b!.y - a!.y)).toBeLessThan(20);
  }
  await button.click();
  await expect(button).toHaveAttribute("aria-pressed", "true");
  const frame = page.frameLocator("iframe.plugin-frame");
  await expect(frame.locator("#kind")).toHaveText("surface:view");
  await button.click();
  await expect(button).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("iframe.plugin-frame")).toHaveCount(0);
});

test("Settings > Plugins shows a Settings button with the plugin's page, and a toggle for the top-bar button", async ({
  page,
}) => {
  const id = await start(page);
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await openSettingsCategory(page, "plugins");
  const dialog = page.getByTestId("settings-dialog");
  const toggle = dialog.getByTestId(`plugin-toolbar-toggle-plugin.${id}.inbox`);
  await expect(toggle).toBeChecked();
  await toggle.uncheck();
  await expect(page.getByTestId(`plugin-toolbar-plugin.${id}.inbox`)).toHaveCount(0);
  await toggle.check();
  await expect(page.getByTestId(`plugin-toolbar-plugin.${id}.inbox`)).toBeVisible();

  await dialog.getByTestId(`plugin-settings-${id}`).click();
  const frame = dialog.frameLocator("iframe.plugin-frame");
  await expect(frame.locator("#kind")).toHaveText("surface:settings");
  await dialog.getByTestId("plugin-settings-back").click();
  await expect(dialog.getByTestId(`plugin-row-${id}`)).toBeVisible();
});

test("settings.open from a view opens Settings on the plugin's page", async ({ page }) => {
  const id = await start(page);
  await page.getByTestId(`plugin-toolbar-plugin.${id}.inbox`).click();
  await page.frameLocator("iframe.plugin-frame").locator("#open-settings").click();
  const dialog = page.getByTestId("settings-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("plugin-settings-page")).toBeVisible();
  await expect(dialog.frameLocator("iframe.plugin-frame").locator("#kind")).toHaveText(
    "surface:settings",
  );
});

test("settings.open from a background frame is declined and opens nothing", async ({ page }) => {
  const id = await start(page);
  await page.evaluate((i) => (window as unknown as W).__postapadPlugins.runCommand(i, "bg"), id);
  await expect
    .poll(() => page.evaluate((i) => (window as unknown as W).__postapadPlugins.data(i, "bg"), id))
    .toBe("declined");
  await expect(page.getByTestId("settings-dialog")).toBeHidden();
});

test("the settings frame is torn down when the dialog closes and when the plugin is turned off", async ({
  page,
}) => {
  const id = await start(page);
  const frames = page.locator(`iframe.plugin-frame[data-plugin="${id}"]`);
  const openPage = async () => {
    await page.keyboard.press("Control+Shift+P");
    await page.getByRole("dialog").getByRole("combobox").fill("settings");
    await page.keyboard.press("Enter");
    await openSettingsCategory(page, "plugins");
    await page.getByTestId("settings-dialog").getByTestId(`plugin-settings-${id}`).click();
    await expect(frames).toHaveCount(1);
  };
  await openPage();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("settings-dialog")).toBeHidden();
  await expect(frames).toHaveCount(0);
  // The next ordinary visit starts on the list, not on the plugin's page.
  await page.keyboard.press("Control+,");
  await expect(page.getByTestId("settings-dialog")).toBeVisible();
  await expect(page.getByTestId("plugin-settings-page")).toHaveCount(0);
  await page.keyboard.press("Escape");

  await openPage();
  await page.evaluate((i) => (window as unknown as W).__postapadPlugins.disable(i), id);
  await expect(frames).toHaveCount(0);
  await expect(page.getByTestId("plugin-settings-page")).toHaveCount(0);
});

test("a toolbar view draws the built-in icon its manifest names", async ({ page }) => {
  const id = await start(page, "calendar");
  const glyph = page.getByTestId(`plugin-toolbar-plugin.${id}.inbox`).locator("svg");
  await expect(glyph).toHaveAttribute("data-icon", "calendar");
});

test("a toolbar view draws manifest path data as a plain path", async ({ page }) => {
  const id = await start(page, { path: "M4 4h16v16H4z" });
  const svg = page.getByTestId(`plugin-toolbar-plugin.${id}.inbox`).locator("svg");
  await expect(svg.locator("path")).toHaveAttribute("d", "M4 4h16v16H4z");
  await expect(svg.locator("*")).toHaveCount(1);
});
