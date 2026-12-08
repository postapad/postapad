// This device's sharing identity and paired devices against the real IndexedDB and the real lazily loaded crypto build
// (which needs 'wasm-unsafe-eval' in the page's policy; the fixture fails the test on any CSP violation). Chromium only.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import type { ShareTestHook } from "../src/share/test-hook";

type Hooks = { __postapadShareTest: ShareTestHook };

const hook = <K extends keyof ShareTestHook>(
  page: Page,
  method: K,
  ...args: Parameters<ShareTestHook[K]>
): Promise<Awaited<ReturnType<ShareTestHook[K]>>> =>
  page.evaluate(
    ([m, a]) => {
      const h = (globalThis as unknown as Hooks).__postapadShareTest as unknown as Record<
        string,
        (...x: unknown[]) => Promise<unknown>
      >;
      return h[m]!(...a);
    },
    [method, args] as [string, unknown[]],
  ) as Promise<Awaited<ReturnType<ShareTestHook[K]>>>;

const ready = async (page: Page) => {
  await page.waitForFunction(() => "__postapadShareTest" in globalThis);
};

test.beforeEach(async ({ browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
});

test("the crypto build loads only when asked, and the identity is created once, sealed and kept across reloads", async ({
  page,
}) => {
  const wasm: string[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith(".wasm")) wasm.push(r.url());
  });
  await page.goto("/");
  await ready(page);
  expect(await hook(page, "loadIdentity")).toBeNull();
  expect(wasm).toEqual([]);

  const id = await hook(page, "ensureIdentity");
  expect(id.deviceId).toMatch(/^[a-z2-7]{26}$/);
  expect(wasm.length).toBeGreaterThan(0);
  // Serialising the keys object carries no private key.
  expect(id.json).not.toContain(id.noisePrivate);
  expect(id.json).not.toContain(id.agePrivate);

  // At rest: one sealed record (iv + ciphertext) holding none of the keys in any form we can spell.
  const raw = await hook(page, "rawIdentityRecord");
  expect(raw?.keys.sort()).toEqual(["data", "iv"]);
  for (const secret of [id.noisePrivate, id.agePrivate, id.noisePublic, id.deviceId])
    expect(raw?.data).not.toContain(secret);
  // Nothing in localStorage either.
  const ls = await page.evaluate(() => JSON.stringify({ ...localStorage }));
  expect(ls).not.toContain(id.noisePrivate);
  expect(ls).not.toContain(id.deviceId);

  const fp = await hook(page, "fingerprint", id.noisePublic);
  expect(fp).toMatch(/^\d{5}( \d{5}){5}$/);

  await page.reload();
  await ready(page);
  expect(await hook(page, "loadIdentity")).toEqual({
    deviceId: id.deviceId,
    noisePublic: id.noisePublic,
  });
  const again = await hook(page, "ensureIdentity");
  expect(again.noisePrivate).toBe(id.noisePrivate);

  await hook(page, "resetIdentity");
  expect(await hook(page, "loadIdentity")).toBeNull();
});

test("two tabs creating the identity at once end with the same one", async ({ page, context }) => {
  await page.goto("/");
  const other = await context.newPage();
  await other.goto("/");
  await Promise.all([ready(page), ready(other)]);
  const [a, b] = await Promise.all([hook(page, "ensureIdentity"), hook(other, "ensureIdentity")]);
  expect(a.deviceId).toBe(b.deviceId);
  expect(a.noisePrivate).toBe(b.noisePrivate);
});

test("paired devices survive a reload and are removed only on request", async ({ page }) => {
  await page.goto("/");
  await ready(page);
  const deviceId = "b".repeat(26);
  await hook(page, "savePair", {
    deviceId,
    name: "  Kitchen tablet ",
    noisePublic: "11".repeat(32),
    agePublic: "22".repeat(32),
    via: "qr-mutual",
  });
  await page.reload();
  await ready(page);
  expect(await hook(page, "listPairs")).toEqual([
    { deviceId, name: "Kitchen tablet", lastSeen: null },
  ]);
  await hook(page, "removePair", deviceId);
  expect(await hook(page, "listPairs")).toEqual([]);
});
