// Pairing two devices end to end: a code, a QR invite and a face-to-face key swap, in two browser contexts that talk
// through an in-memory relay (fake-relay.ts, no server). The camera is replaced by handing the scanned text to the
// open scan view. Chromium only (the crypto build and the relay sockets are the same everywhere; one engine is enough).
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { FakeRelay, RELAY_URL } from "./fake-relay";
import { openSettingsCategory } from "./support/settings";

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
});

const FINGERPRINT = /^(\d{5} ){5}\d{5}$/;

/** Starts a page that has the relay in its settings (on) or none at all. */
async function device(
  page: Page,
  relay: FakeRelay | null,
  options: { relayOn: boolean } = { relayOn: true },
): Promise<void> {
  await page.addInitScript(
    ([url, on]) => {
      try {
        const k = "postapad:settings";
        const cur = JSON.parse(localStorage.getItem(k) ?? "{}") as Record<string, unknown>;
        if (!("share" in cur) && on)
          localStorage.setItem(
            k,
            JSON.stringify({ ...cur, share: { relays: [{ url, enabled: true }] } }),
          );
      } catch {
        /* no storage in this frame */
      }
      Object.defineProperty(navigator, "mediaDevices", {
        configurable: true,
        value: {
          getUserMedia: async () => {
            throw new DOMException("no camera in tests", "NotFoundError");
          },
        },
      });
    },
    [RELAY_URL, options.relayOn] as const,
  );
  if (relay) await relay.attach(page);
  await page.goto("/");
}

async function secondDevice(
  browser: Browser,
  relay: FakeRelay | null,
  options?: { relayOn: boolean },
): Promise<{ ctx: BrowserContext; page: Page }> {
  const baseURL = test.info().project.use.baseURL;
  const ctx = await browser.newContext({ baseURL });
  const page = await ctx.newPage();
  await device(page, relay, options);
  return { ctx, page };
}

async function openSettings(page: Page): Promise<void> {
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("settings-dialog")).toBeVisible();
  await openSettingsCategory(page, "sharing");
}

async function openPair(page: Page, option?: string): Promise<void> {
  await openSettings(page);
  await page.getByTestId("pair-open").click();
  await expect(page.getByTestId("pair-dialog")).toBeVisible();
  if (option) await page.getByTestId(option).click();
}

async function allowRelay(page: Page): Promise<void> {
  await page.getByTestId("pair-gate-connect").click();
}

async function feedScan(page: Page, text: string): Promise<void> {
  // The scan view takes the test's scanned text once it has started (it then also reports the missing camera).
  await expect(page.getByTestId("pair-scan")).not.toHaveAttribute("data-phase", "starting");
  await page.evaluate((t) => {
    window.dispatchEvent(new CustomEvent("postapad:test-scan", { detail: t }));
  }, text);
}

async function closePair(page: Page): Promise<void> {
  await page.getByTestId("pair-done-close").click();
  await expect(page.getByTestId("pair-dialog")).toBeHidden();
}

test("pairs two devices with a code, each shows the other, and the fingerprints match", async ({
  page,
  browser,
}) => {
  const relay = new FakeRelay();
  await device(page, relay);
  const b = await secondDevice(browser, relay);

  await openPair(page, "pair-opt-show-code");
  await allowRelay(page);
  await expect(page.getByTestId("pair-code")).toBeVisible();
  const code = (await page.getByTestId("pair-code").textContent())!.trim();
  expect(code).toMatch(/^\d{1,4}-\d{3} \d{3}$/);

  await openPair(b.page, "pair-opt-enter-code");
  await allowRelay(b.page);
  await b.page.getByTestId("pair-code-input").fill(code);
  await b.page.getByTestId("pair-code-submit").click();

  await expect(page.getByTestId("pair-done")).toBeVisible();
  await expect(b.page.getByTestId("pair-done")).toBeVisible();
  await expect(page.getByTestId("pair-done-fingerprint")).toHaveText(FINGERPRINT);
  await closePair(page);
  await closePair(b.page);

  // Each side lists the other; A's list shows what B's own settings show as B's fingerprint, and the other way round.
  await expect(page.getByTestId("device-item-0")).toBeVisible();
  await expect(b.page.getByTestId("device-item-0")).toBeVisible();
  const fpOnA = await page.getByTestId("device-fingerprint-0").textContent();
  const ownOnB = await b.page.getByTestId("share-own-fingerprint").textContent();
  expect(fpOnA).toBe(ownOnB);
  const fpOnB = await b.page.getByTestId("device-fingerprint-0").textContent();
  const ownOnA = await page.getByTestId("share-own-fingerprint").textContent();
  expect(fpOnB).toBe(ownOnA);

  // The relay only ever carried opaque bodies: no readable device name and not the code's digits.
  const seen = relay.signals.map((s) => Buffer.from(s, "base64").toString("latin1")).join("");
  expect(seen).not.toContain("Postapad on");
  expect(seen).not.toContain(code.replace(/\D/g, "").slice(-6));
  await b.ctx.close();
});

test("a wrong code pairs nothing on either side", async ({ page, browser }) => {
  const relay = new FakeRelay();
  await device(page, relay);
  const b = await secondDevice(browser, relay);

  await openPair(page, "pair-opt-show-code");
  await allowRelay(page);
  await expect(page.getByTestId("pair-code")).toBeVisible();
  const code = (await page.getByTestId("pair-code").textContent())!.trim();
  const wrong = code.replace(/\d$/, (d) => String((Number(d) + 1) % 10));

  await openPair(b.page, "pair-opt-enter-code");
  await allowRelay(b.page);
  await b.page.getByTestId("pair-code-input").fill(wrong);
  await b.page.getByTestId("pair-code-submit").click();

  await expect(page.getByTestId("pair-error")).toHaveAttribute("data-code", "wrong-code");
  await expect(b.page.getByTestId("pair-error")).toHaveAttribute("data-code", "wrong-code");
  await page.getByTestId("pair-close").click();
  await b.page.getByTestId("pair-close").click();
  await expect(page.getByTestId("devices-empty")).toBeVisible();
  await expect(b.page.getByTestId("devices-empty")).toBeVisible();
  await b.ctx.close();
});

test("pairs with a QR invite: one device shows it, the other scans it", async ({
  page,
  browser,
}) => {
  const relay = new FakeRelay();
  await device(page, relay);
  const b = await secondDevice(browser, relay);

  await openPair(page, "pair-opt-show-invite");
  await allowRelay(page);
  await expect(page.getByTestId("pair-invite-qr")).toBeVisible();
  const invite = await page.getByTestId("pair-invite-qr").getAttribute("data-qr-text");
  expect(invite).toMatch(/^PPI1[0-9A-Z $%*+\-./:]+$/);

  await openPair(b.page, "pair-opt-scan");
  await feedScan(b.page, invite!);
  await allowRelay(b.page); // "Connect to localhost:8787?" before the first request
  await expect(page.getByTestId("pair-done")).toBeVisible();
  await expect(b.page.getByTestId("pair-done")).toBeVisible();
  await closePair(page);
  await closePair(b.page);
  await expect(page.getByTestId("device-item-0")).toBeVisible();
  await expect(b.page.getByTestId("device-item-0")).toBeVisible();
  await b.ctx.close();
});

test("swaps key cards face to face with no relay at all", async ({ page, browser }) => {
  await device(page, null, { relayOn: false });
  const b = await secondDevice(browser, null, { relayOn: false });

  await openPair(page, "pair-opt-mutual");
  await openPair(b.page, "pair-opt-mutual");
  const cardA = await page.getByTestId("pair-key-qr").getAttribute("data-qr-text");
  const cardB = await b.page.getByTestId("pair-key-qr").getAttribute("data-qr-text");
  expect(cardA).toMatch(/^PPK1/);

  await feedScan(page, cardB!);
  await feedScan(b.page, cardA!);
  // Each shows the other's fingerprint for a glance check, which is the other's own.
  await expect(page.getByTestId("pair-card-fingerprint")).toHaveText(
    (await b.page.getByTestId("pair-own-fingerprint").textContent())!,
  );
  await page.getByTestId("pair-card-add").click();
  await b.page.getByTestId("pair-card-add").click();
  await expect(page.getByTestId("pair-done")).toBeVisible();
  await expect(b.page.getByTestId("pair-done")).toBeVisible();
  await closePair(page);
  await closePair(b.page);
  await expect(page.getByTestId("device-item-0")).toBeVisible();
  await expect(b.page.getByTestId("device-item-0")).toBeVisible();
  await b.ctx.close();
});

test("renames a paired device, and Remove device is the only way to delete it", async ({
  page,
  browser,
}) => {
  const relay = new FakeRelay();
  await device(page, relay);
  const b = await secondDevice(browser, null, { relayOn: false });
  // Pair offline, so one device needs no relay.
  await openPair(page, "pair-opt-mutual");
  await openPair(b.page, "pair-opt-mutual");
  await feedScan(page, (await b.page.getByTestId("pair-key-qr").getAttribute("data-qr-text"))!);
  await page.getByTestId("pair-card-add").click();
  await closePair(page);

  await page.getByTestId("device-rename-0").click();
  await page.getByTestId("device-rename-input-0").fill("Kitchen tablet");
  await page.getByTestId("device-rename-save-0").click();
  await expect(page.getByTestId("device-name-0")).toHaveText("Kitchen tablet");
  await page.reload();
  await openSettings(page);
  await expect(page.getByTestId("device-name-0")).toHaveText("Kitchen tablet");

  // Asking is not removing; only the confirmed button removes.
  await page.getByTestId("device-remove-0").click();
  await expect(page.getByTestId("device-name-0")).toBeVisible();
  await page.getByTestId("device-remove-confirm-0").click();
  await expect(page.getByTestId("devices-empty")).toBeVisible();
  await b.ctx.close();
});

test("no relay exists by default; adding one needs a valid address and stays off until turned on", async ({
  page,
}) => {
  await device(page, null, { relayOn: false });
  const requests: string[] = [];
  page.on("websocket", (ws) => requests.push(ws.url()));
  await openSettings(page);
  await expect(page.getByTestId("relay-empty")).toBeVisible();

  await page.getByTestId("relay-url").fill("https://relay.example.com");
  await page.getByTestId("relay-add").click();
  await expect(page.getByTestId("relay-error")).toBeVisible();
  await page.getByTestId("relay-url").fill("wss://relay.example.com/ws");
  await page.getByTestId("relay-add").click();
  await expect(page.getByTestId("relay-item-0")).toContainText("relay.example.com");
  await expect(page.getByTestId("relay-enabled-0")).not.toBeChecked();
  await expect(page.getByTestId("relay-reload")).toHaveCount(0);

  // Turning it on admits it only after a reload (the page's network lock cannot be widened).
  await page.getByTestId("relay-enabled-0").check();
  await expect(page.getByTestId("relay-reload")).toBeVisible();

  // Without an enabled relay the code and QR options are unavailable, face to face still is.
  await page.getByTestId("relay-enabled-0").uncheck();
  await page.getByTestId("pair-open").click();
  await expect(page.getByTestId("pair-no-relay")).toBeVisible();
  await expect(page.getByTestId("pair-opt-show-code")).toBeDisabled();
  await expect(page.getByTestId("pair-opt-mutual")).toBeEnabled();
  expect(requests).toEqual([]);
});

test("a relay in token mode: pairing says a token is needed, and works once it is saved next to the relay", async ({
  page,
  browser,
}) => {
  const token = "s3cret-Token_0123";
  const relay = new FakeRelay({ token });
  await device(page, relay);
  const b = await secondDevice(browser, relay);

  // No token yet: the relay refuses and the dialog says why.
  await openPair(page, "pair-opt-show-code");
  await allowRelay(page);
  await expect(page.getByTestId("pair-error")).toHaveAttribute("data-code", "needs-token");
  await page.getByTestId("pair-close").click();

  // A bad token is refused by the field itself, a good one is saved and masked.
  await page.getByTestId("relay-token-0").fill("two words");
  await page.getByTestId("relay-token-save-0").click();
  await expect(page.getByTestId("relay-token-error-0")).toBeVisible();
  await page.getByTestId("relay-token-0").fill(token);
  await page.getByTestId("relay-token-save-0").click();
  await expect(page.getByTestId("relay-token-remove-0")).toBeVisible();
  await expect(page.getByTestId("relay-token-0")).toHaveValue("");

  await page.getByTestId("pair-open").click();
  await page.getByTestId("pair-opt-show-code").click();
  await expect(page.getByTestId("pair-code")).toBeVisible();
  const code = (await page.getByTestId("pair-code").textContent())!.trim();

  // The other device has the token too, and pairs.
  await openSettings(b.page);
  await b.page.getByTestId("relay-token-0").fill(token);
  await b.page.getByTestId("relay-token-save-0").click();
  await expect(b.page.getByTestId("relay-token-remove-0")).toBeVisible();
  await b.page.getByTestId("pair-open").click();
  await b.page.getByTestId("pair-opt-enter-code").click();
  await allowRelay(b.page);
  await b.page.getByTestId("pair-code-input").fill(code);
  await b.page.getByTestId("pair-code-submit").click();
  await expect(page.getByTestId("pair-done")).toBeVisible();
  await expect(b.page.getByTestId("pair-done")).toBeVisible();

  // The token travelled only in `hello`: not in any socket address, not in the settings.
  expect(relay.helloTokens).toContain(token);
  expect(relay.urls.join(" ")).not.toContain(token);
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }));
  expect(stored).not.toContain(token);

  // Forgetting the token removes it.
  await closePair(page);
  await page.getByTestId("relay-token-remove-0").click();
  await expect(page.getByTestId("relay-token-remove-0")).toHaveCount(0);
  await b.ctx.close();
});
