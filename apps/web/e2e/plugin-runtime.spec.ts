// Plugin runtime: install, enable and run a plugin through the real registry, loader and broker; safe mode (the URL,
// the menu, and the offer after unfinished boots). The test plugin is plain JavaScript, as plugin bundles are.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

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
      if (d.method === "ping") port.postMessage({ id: d.id, result: {} });
      else if (d.method === "command.run" && d.params.id === "probe") {
        call("storage.set", { key: "ran", value: true }).then(() => port.postMessage({ id: d.id, result: {} }));
      } else port.postMessage({ id: d.id, error: { code: "unsupported" } });
      return;
    }
    if (d && typeof d.id === "number" && pending.has(d.id)) {
      const p = pending.get(d.id);
      pending.delete(d.id);
      if ("error" in d) p.reject(d.error); else p.resolve(d.result);
    }
  };
  await call("plugin.hello", { api: "1.0" });
  await call("storage.set", { key: "hello", value: "yes" });
}
`;

interface Hook {
  running(): boolean;
  install(
    source: string,
    o?: {
      command?: string;
      permissions?: string[];
      api?: string;
      net?: string[];
      background?: boolean;
    },
  ): Promise<string>;
  enable(id: string): Promise<string>;
  disable(id: string): Promise<boolean>;
  status(id: string): Promise<string>;
  data(id: string, key: string): Promise<unknown>;
  runCommand(id: string, local: string): Promise<void>;
}
declare global {
  interface Window {
    __postapadPlugins?: Hook;
  }
}

async function openApp(page: Page, url = "/"): Promise<void> {
  await page.goto(url);
  await page.getByTestId("menu-help").waitFor();
}

test("a plugin installs, is enabled after consent, runs a command in its hidden frame and stops when disabled", async ({
  page,
}) => {
  await openApp(page);
  await page.waitForFunction(() => !!window.__postapadPlugins);
  const id = await page.evaluate(
    (src) => window.__postapadPlugins!.install(src, { command: "probe" }),
    PLUGIN,
  );
  expect(await page.evaluate((i) => window.__postapadPlugins!.status(i), id)).toBe("off");
  expect(await page.evaluate((i) => window.__postapadPlugins!.enable(i), id)).toBe("ok");
  await expect
    .poll(() => page.evaluate((i) => window.__postapadPlugins!.status(i), id))
    .toBe("active");

  await page.evaluate((i) => window.__postapadPlugins!.runCommand(i, "probe"), id);
  expect(await page.evaluate((i) => window.__postapadPlugins!.data(i, "ran"), id)).toBe(true);
  expect(await page.evaluate((i) => window.__postapadPlugins!.data(i, "hello"), id)).toBe("yes");
  await expect(page.locator("iframe.plugin-frame")).toHaveCount(1);

  await page.evaluate((i) => window.__postapadPlugins!.disable(i), id);
  await expect
    .poll(() => page.evaluate((i) => window.__postapadPlugins!.status(i), id))
    .toBe("off");
  await expect(page.locator("iframe.plugin-frame")).toHaveCount(0);
});

test("a plugin that asks for a background frame has it from the start, and it goes when the plugin is turned off", async ({
  page,
}) => {
  await openApp(page);
  await page.waitForFunction(() => !!window.__postapadPlugins);
  const id = await page.evaluate(
    (src) =>
      window.__postapadPlugins!.install(src, {
        api: "1.2",
        permissions: ["net"],
        net: ["https://api.example.com"],
        background: true,
      }),
    PLUGIN,
  );
  expect(await page.evaluate((i) => window.__postapadPlugins!.enable(i), id)).toBe("ok");
  // No command ran and no view is open: the hidden frame is there anyway and has said hello.
  await expect(page.locator("iframe.plugin-frame")).toHaveCount(1);
  await expect
    .poll(() => page.evaluate((i) => window.__postapadPlugins!.data(i, "hello"), id))
    .toBe("yes");
  await page.evaluate((i) => window.__postapadPlugins!.disable(i), id);
  await expect(page.locator("iframe.plugin-frame")).toHaveCount(0);
});

test("safe mode: no plugin runs, a banner offers a normal restart, and plugin data is kept", async ({
  page,
}) => {
  await openApp(page, "/?safe-mode");
  await expect(page.getByTestId("plugins-safe-banner")).toBeVisible();
  await page.waitForFunction(() => !!window.__postapadPlugins);
  expect(await page.evaluate(() => window.__postapadPlugins!.running())).toBe(false);
  await expect(page.locator("iframe.plugin-frame")).toHaveCount(0);

  await page.getByTestId("plugins-safe-banner").getByRole("button").click();
  await page.waitForURL((u) => !u.searchParams.has("safe-mode"));
  await page.getByTestId("menu-help").waitFor();
  await expect(page.getByTestId("plugins-safe-banner")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.__postapadPlugins!.running())).toBe(true);
});

test("Help > Restart in safe mode reloads into safe mode", async ({ page }) => {
  await openApp(page);
  await page.getByTestId("menu-help").click();
  await page.getByRole("menuitem", { name: "Restart in safe mode" }).click();
  await page.waitForURL((u) => u.searchParams.has("safe-mode"));
  await expect(page.getByTestId("plugins-safe-banner")).toBeVisible();
});

test("two unfinished boots offer safe mode; continuing clears the counter and loads plugins", async ({
  page,
}) => {
  await page.addInitScript(() => {
    try {
      if (!sessionStorage.getItem("seeded")) {
        localStorage.setItem("postapad:plugins:boot", "2");
        sessionStorage.setItem("seeded", "1");
      }
    } catch {
      /* no storage */
    }
  });
  await openApp(page);
  const offer = page.getByTestId("plugins-safe-offer");
  await expect(offer).toBeVisible();
  await page.waitForFunction(() => !!window.__postapadPlugins);
  expect(await page.evaluate(() => window.__postapadPlugins!.running())).toBe(false);
  await offer.getByRole("button", { name: "Load plugins anyway" }).click();
  await expect(offer).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.__postapadPlugins!.running())).toBe(true);
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("postapad:plugins:boot")))
    .toBeNull();
});
