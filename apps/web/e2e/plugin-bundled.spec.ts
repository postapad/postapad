// Bundled first-party plugins: the build ships signed packages under /plugins/, the first start installs them, and the
// user's later choices (off, removed) are never undone by a restart. Needs a build made with the plugins repository's
// packages signed by the browser-test key: when the build
// carries no bundled plugins the tests skip.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

interface Row {
  id: string;
  version: string;
  enabled: boolean;
  signedByPostapad: boolean;
}
interface Hook {
  installed(): Promise<Row[]>;
  enable(id: string): Promise<string>;
  disable(id: string): Promise<boolean>;
  uninstall(id: string): Promise<boolean>;
  reseed(): Promise<Record<string, string>>;
}
const hook = <T>(page: Page, fn: (h: Hook) => Promise<T>): Promise<T> =>
  page.evaluate(`(${fn.toString()})(window.__postapadPlugins)`) as Promise<T>;

async function openApp(page: Page, url = "/"): Promise<void> {
  await page.goto(url);
  await page.getByTestId("menu-help").waitFor();
  await page.waitForFunction(
    () => !!(window as unknown as { __postapadPlugins?: unknown }).__postapadPlugins,
  );
}

async function bundledOrSkip(page: Page): Promise<Row[]> {
  await expect.poll(() => hook(page, (h) => h.installed()).then((r) => r.length >= 0)).toBe(true);
  const rows = await hook(page, (h) => h.installed());
  test.skip(rows.length === 0, "this build has no bundled plugins");
  return rows;
}

test("the bundled plugins appear on the first start, signed by Postapad and off", async ({
  page,
}) => {
  await openApp(page);
  const rows = await bundledOrSkip(page);
  expect(rows.map((r) => r.id).sort()).toEqual(["cat", "gantt", "kanban", "stickies"]);
  const pinned: Record<string, string> = {
    cat: "0.1.0",
    gantt: "0.1.0",
    kanban: "1.0.0",
    stickies: "0.1.0",
  };
  for (const r of rows) {
    expect(r.signedByPostapad).toBe(true);
    expect(r.version).toBe(pinned[r.id]);
    expect(r.enabled).toBe(false);
  }
});

test("a bundled plugin the user turned off stays off after a restart and a reseed; a removed one stays removed", async ({
  page,
}) => {
  await openApp(page);
  await bundledOrSkip(page);
  // Turn one on (if it needs consent the call says so; the choice below is what is tested), then off.
  await hook(page, (h) => h.enable("cat"));
  await hook(page, (h) => h.disable("cat"));
  await hook(page, (h) => h.uninstall("stickies"));

  await page.reload();
  await page.getByTestId("menu-help").waitFor();
  await page.waitForFunction(
    () => !!(window as unknown as { __postapadPlugins?: unknown }).__postapadPlugins,
  );
  const after = await hook(page, (h) => h.installed());
  expect(after.find((r) => r.id === "cat")?.enabled).toBe(false);
  expect(after.some((r) => r.id === "stickies")).toBe(false);
  expect(after.map((r) => r.id).sort()).toEqual(["cat", "gantt", "kanban"]);

  const seeded = await hook(page, (h) => h.reseed());
  expect(seeded["stickies"]).toBe("removed-by-user");
  expect(seeded["cat"]).toBe("kept");
  expect((await hook(page, (h) => h.installed())).find((r) => r.id === "cat")?.enabled).toBe(false);
});

test("the service worker precache and release list include the bundled packages", async ({
  page,
}) => {
  await openApp(page);
  await bundledOrSkip(page);
  const lock = await (await page.request.get("/plugins/bundled.json")).json();
  expect(lock.plugins.length).toBe(4);
  const release = await (await page.request.get("/release.json")).json();
  for (const p of lock.plugins) expect(Object.keys(release.files)).toContain(`plugins/${p.source}`);
  expect(Object.keys(release.files)).toContain("plugins/bundled.json");
});
