// Sending notes to a paired device end to end: two browser contexts pair through the in-memory relay (fake-relay.ts),
// one sends from the Share dialog, the other accepts, finds the bundle in its inbox and imports it (identical notes
// skipped, a changed note kept as a copy). Also: a receiver that reloads mid-transfer picks up where it stopped without
// being asked again, the relay forwarder fallback with its "Relayed" badge, and the IndexedDB transfer store contract
// (that one in Chromium and WebKit; the rest Chromium only, as WebRTC between two headless contexts needs it).
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { FakeRelay, RELAY_URL } from "./fake-relay";
import { openSettingsCategory } from "./support/settings";

// Chromium hides local addresses behind mDNS names that two contexts of a headless browser cannot always resolve.
// (Chromium flag only: the WebKit run of the store contract launches as usual.)
test.use({
  launchOptions: async ({ browserName }, use) => {
    await use(
      browserName === "chromium" ? { args: ["--disable-features=WebRtcHideLocalIpsWithMdns"] } : {},
    );
  },
});

interface NotesHook {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
  text(id: string): Promise<string>;
}

interface SessionHook {
  transferStoreContract(): Promise<string[]>;
  stallAfter(n: number | null): void;
  stalled(): boolean;
  disableDirect(): void;
  addAttachment(noteId: string, name: string, size: number): Promise<void>;
  transfers(): Promise<{ tid: string; state: string; chunks: number }[]>;
  state(): string;
}

type Hooks = { __postapadTest: NotesHook; __postapadSessionTest: SessionHook };

/** Starts a page with the relay in its settings; `receive` turns on "Receive while the app is open". */
async function device(page: Page, relay: FakeRelay, receive = false): Promise<void> {
  await page.addInitScript(
    ([url, on]) => {
      try {
        const k = "postapad:settings";
        const cur = JSON.parse(localStorage.getItem(k) ?? "{}") as Record<string, unknown>;
        if (!("share" in cur))
          localStorage.setItem(
            k,
            JSON.stringify({ ...cur, share: { relays: [{ url, enabled: true }], receive: on } }),
          );
      } catch {
        /* no storage in this frame */
      }
    },
    [RELAY_URL, receive] as const,
  );
  await relay.attach(page);
  await page.goto("/");
  await ready(page);
}

async function ready(page: Page): Promise<void> {
  await page.waitForFunction(
    () => "__postapadTest" in globalThis && "__postapadSessionTest" in globalThis,
    undefined,
    { timeout: 30_000 },
  );
}

async function secondDevice(
  browser: Browser,
  relay: FakeRelay,
  receive = false,
): Promise<{ ctx: BrowserContext; page: Page; problems: string[] }> {
  const baseURL = test.info().project.use.baseURL;
  const ctx = await browser.newContext({ baseURL });
  const page = await ctx.newPage();
  // This context is not the `page` fixture, so collect its problems by hand.
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(m.text());
  });
  await device(page, relay, receive);
  return { ctx, page, problems };
}

async function openSettings(page: Page): Promise<void> {
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("settings-dialog")).toBeVisible();
  await openSettingsCategory(page, "sharing");
}

/** Pairs two pages with a code and leaves both with no dialog open. */
async function pair(a: Page, b: Page): Promise<void> {
  await openSettings(a);
  await a.getByTestId("pair-open").click();
  await a.getByTestId("pair-opt-show-code").click();
  await a.getByTestId("pair-gate-connect").click();
  await expect(a.getByTestId("pair-code")).toBeVisible();
  const code = (await a.getByTestId("pair-code").textContent())!.trim();

  await openSettings(b);
  await b.getByTestId("pair-open").click();
  await b.getByTestId("pair-opt-enter-code").click();
  await b.getByTestId("pair-gate-connect").click();
  await b.getByTestId("pair-code-input").fill(code);
  await b.getByTestId("pair-code-submit").click();

  for (const p of [a, b]) {
    await expect(p.getByTestId("pair-done")).toBeVisible();
    await p.getByTestId("pair-done-close").click();
    await expect(p.getByTestId("device-item-0")).toBeVisible();
    await p.keyboard.press("Escape");
    await expect(p.getByTestId("settings-dialog")).toBeHidden();
  }
}

async function newNote(page: Page, body: string): Promise<string> {
  const before = await page.getByTestId("note-row").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  const ids = await page.evaluate(() => (globalThis as unknown as Hooks).__postapadTest.ids());
  const id = ids[ids.length - 1]!;
  await page.evaluate(
    ([i, t]) => (globalThis as unknown as Hooks).__postapadTest.setBody(i!, t!),
    [id, body],
  );
  return id;
}

const noteText = (page: Page, id: string) =>
  page.evaluate((i) => (globalThis as unknown as Hooks).__postapadTest.text(i), id);

/** File > Share notes…, every note, "Send to a paired device", the only paired device, Send. */
async function sendAll(page: Page): Promise<void> {
  await page.getByRole("menuitem", { name: "File" }).click();
  await page.getByRole("menuitem", { name: /Share notes/ }).click();
  await expect(page.getByTestId("share-dialog")).toBeVisible();
  await page.getByTestId("share-scope-all").check();
  await page.getByTestId("share-output-device").check();
  await expect(page.getByTestId("share-device-0")).toBeChecked();
  // The relay was agreed to while pairing, so there is nothing more to agree to here.
  await expect(page.getByTestId("session-gate")).toHaveCount(0);
  await page.getByTestId("share-dialog-confirm").click();
  await expect(page.getByTestId("share-send")).toBeVisible();
}

async function closeShare(page: Page): Promise<void> {
  await page.getByTestId("share-dialog-confirm").click(); // "Done"
  await expect(page.getByTestId("share-dialog")).toBeHidden();
}

async function openReceive(page: Page): Promise<void> {
  await page.getByRole("menuitem", { name: "File" }).click();
  await page.getByRole("menuitem", { name: /Receive from devices/ }).click();
  await expect(page.getByTestId("receive-dialog")).toBeVisible();
}

test.describe("send to a paired device", () => {
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== "chromium", "Chromium only");
  });

  test("sends, the receiver accepts and imports; a changed note is kept as a copy", async ({
    page,
    browser,
  }) => {
    test.setTimeout(120_000);
    const relay = new FakeRelay();
    await device(page, relay);
    const b = await secondDevice(browser, relay);
    await pair(page, b.page);

    const alpha = await newNote(page, "# Alpha\nfirst\n");
    await newNote(page, "# Beta\nsecond\n");
    const sent = await noteText(page, alpha);

    // While the Receive dialog is open, the paired devices can reach this one.
    await openReceive(b.page);
    await expect(b.page.getByTestId("receive-listen")).toHaveAttribute("data-state", "on");
    await expect(b.page.getByTestId("inbox-empty")).toBeVisible();
    const notesOnB = await b.page.getByTestId("note-row").count();

    await sendAll(page);
    // Nothing moves until the receiver says yes.
    await expect(b.page.getByTestId("receive-offer-0")).toBeVisible({ timeout: 45_000 });
    await expect(page.getByTestId("share-send")).toHaveAttribute("data-status", "sending");
    await b.page.getByTestId("receive-accept-0").click();
    await expect(page.getByTestId("share-send")).toHaveAttribute("data-status", "done", {
      timeout: 45_000,
    });
    await closeShare(page);

    // It lands in the inbox; nothing is imported until Import.
    await expect(b.page.getByTestId("inbox-item-0")).toBeVisible();
    await expect(b.page.getByTestId("note-row")).toHaveCount(notesOnB);
    await b.page.getByTestId("inbox-import-0").click();
    await expect(b.page.getByTestId("receive-status")).toContainText("2 imported");
    await expect(b.page.getByTestId("inbox-empty")).toBeVisible();
    await expect(b.page.getByTestId("note-row")).toHaveCount(notesOnB + 2);
    expect(await noteText(b.page, alpha)).toBe(sent);

    // Alpha changes on A and everything is sent again: Beta is already there, Alpha is a conflict.
    await page.evaluate(
      (i) => (globalThis as unknown as Hooks).__postapadTest.setBody(i, "# Alpha\nchanged on A\n"),
      alpha,
    );
    await sendAll(page);
    await expect(b.page.getByTestId("receive-offer-0")).toBeVisible({ timeout: 45_000 });
    await b.page.getByTestId("receive-accept-0").click();
    await expect(page.getByTestId("share-send")).toHaveAttribute("data-status", "done", {
      timeout: 45_000,
    });
    await b.page.getByTestId("inbox-import-0").click();
    await expect(b.page.getByTestId("inbox-choice-0")).toBeVisible();
    await expect(b.page.getByTestId("inbox-keep-both-0")).toBeChecked();
    await b.page.getByTestId("inbox-import-0").click();
    await expect(b.page.getByTestId("receive-status")).toContainText("1 kept as copies");
    await expect(b.page.getByTestId("receive-status")).toContainText("1 already here");
    await expect(b.page.getByTestId("note-row")).toHaveCount(notesOnB + 3);
    // The note that was here is untouched; the received version is a separate note.
    expect(await noteText(b.page, alpha)).toBe(sent);
    const idsOnB = await b.page.evaluate(() =>
      (globalThis as unknown as Hooks).__postapadTest.ids(),
    );
    const texts = await Promise.all(idsOnB.map((i) => noteText(b.page, i)));
    expect(texts.filter((x) => x.includes("changed on A"))).toHaveLength(1);

    // The relay carried sealed bodies only.
    const seen = relay.signals.map((s) => Buffer.from(s, "base64").toString("latin1")).join("");
    expect(seen).not.toContain("Alpha");
    expect(b.problems).toEqual([]);
    await b.ctx.close();
  });

  test("a receiver that reloads mid-transfer resumes without being asked again", async ({
    page,
    browser,
  }) => {
    test.setTimeout(150_000);
    const relay = new FakeRelay();
    await device(page, relay);
    const b = await secondDevice(browser, relay, true); // receives while the app is open
    await pair(page, b.page);

    const id = await newNote(page, "# Big\nwith an attachment\n");
    await page.evaluate(
      (i) =>
        (globalThis as unknown as Hooks).__postapadSessionTest.addAttachment(i, "big.bin", 800_000),
      id,
    );
    // The receiver stops storing after a few chunks, as a page about to reload would.
    await b.page.evaluate(() =>
      (globalThis as unknown as Hooks).__postapadSessionTest.stallAfter(8),
    );

    await sendAll(page);
    // The Receive dialog opens by itself for the offer.
    await expect(b.page.getByTestId("receive-offer-0")).toBeVisible({ timeout: 45_000 });
    await b.page.getByTestId("receive-accept-0").click();
    await expect
      .poll(
        () =>
          b.page.evaluate(() => (globalThis as unknown as Hooks).__postapadSessionTest.stalled()),
        {
          timeout: 45_000,
        },
      )
      .toBe(true);
    const partial = await b.page.evaluate(() =>
      (globalThis as unknown as Hooks).__postapadSessionTest.transfers(),
    );
    expect(partial).toHaveLength(1);
    expect(partial[0]!.state).toBe("receiving");
    expect(partial[0]!.chunks).toBeGreaterThanOrEqual(8);

    await b.page.reload();
    await ready(b.page);
    await expect(page.getByTestId("share-send")).toHaveAttribute("data-status", "done", {
      timeout: 90_000,
    });
    await expect
      .poll(() =>
        b.page.evaluate(() => (globalThis as unknown as Hooks).__postapadSessionTest.transfers()),
      )
      .toEqual([expect.objectContaining({ tid: partial[0]!.tid, state: "verified" })]);
    // No second question: the resumed transfer was already accepted.
    const state = JSON.parse(
      await b.page.evaluate(() => (globalThis as unknown as Hooks).__postapadSessionTest.state()),
    ) as { offers: unknown[] };
    expect(state.offers).toEqual([]);
    await expect(b.page.getByTestId("receive-offer-0")).toHaveCount(0);

    if (!(await b.page.getByTestId("receive-dialog").isVisible())) await openReceive(b.page);
    await expect(b.page.getByTestId("inbox-item-0")).toBeVisible();
    await b.page.getByTestId("inbox-import-0").click();
    await expect(b.page.getByTestId("receive-status")).toContainText("1 imported");
    expect(b.problems).toEqual([]);
    await b.ctx.close();
  });

  test("the receiver cancels an incoming transfer: the partial is deleted and nothing is imported", async ({
    page,
    browser,
  }) => {
    test.setTimeout(120_000);
    const relay = new FakeRelay();
    await device(page, relay);
    const b = await secondDevice(browser, relay, true);
    await pair(page, b.page);

    const id = await newNote(page, "# Big\nwith an attachment\n");
    await page.evaluate(
      (i) =>
        (globalThis as unknown as Hooks).__postapadSessionTest.addAttachment(i, "big.bin", 800_000),
      id,
    );
    await b.page.evaluate(() =>
      (globalThis as unknown as Hooks).__postapadSessionTest.stallAfter(6),
    );
    await sendAll(page);
    await expect(b.page.getByTestId("receive-offer-0")).toBeVisible({ timeout: 45_000 });
    await b.page.getByTestId("receive-accept-0").click();
    await expect
      .poll(
        () =>
          b.page.evaluate(() => (globalThis as unknown as Hooks).__postapadSessionTest.stalled()),
        { timeout: 45_000 },
      )
      .toBe(true);

    await b.page.getByTestId("receiving-cancel-0").click();
    await expect(b.page.getByTestId("receiving-0")).toHaveCount(0);
    await expect
      .poll(() =>
        b.page.evaluate(() => (globalThis as unknown as Hooks).__postapadSessionTest.transfers()),
      )
      .toEqual([]);
    await expect(page.getByTestId("share-send")).toHaveAttribute("data-status", "failed", {
      timeout: 45_000,
    });
    await expect(b.page.getByTestId("inbox-empty")).toBeVisible();
    expect(b.problems).toEqual([]);
    await b.ctx.close();
  });

  test("with no direct link, both sides agree once to the relay forwarder and see Relayed", async ({
    page,
    browser,
  }) => {
    test.setTimeout(120_000);
    const relay = new FakeRelay({ forward: true });
    await device(page, relay);
    const b = await secondDevice(browser, relay);
    await pair(page, b.page);
    for (const p of [page, b.page])
      await p.evaluate(() =>
        (globalThis as unknown as Hooks).__postapadSessionTest.disableDirect(),
      );

    const id = await newNote(page, "# Far\naway\n");
    await page.evaluate(
      (i) =>
        (globalThis as unknown as Hooks).__postapadSessionTest.addAttachment(i, "far.bin", 300_000),
      id,
    );
    // Holds the transfer partway so the badges can be read while it runs.
    await b.page.evaluate(() =>
      (globalThis as unknown as Hooks).__postapadSessionTest.stallAfter(4),
    );
    await openReceive(b.page);
    await sendAll(page);

    // Each side is asked once whether to continue through the relay: first the side that opens data links (which
    // one depends on the two devices' keys), then the other once the first has agreed and asks it to.
    const asked = (p: Page) => p.getByTestId("session-question-0").count();
    await expect
      .poll(async () => (await asked(page)) + (await asked(b.page)), { timeout: 45_000 })
      .toBeGreaterThan(0);
    const first = (await asked(page)) > 0 ? page : b.page;
    const second = first === page ? b.page : page;
    await first.getByTestId("session-question-yes-0").click();
    await expect(second.getByTestId("session-question-0")).toBeVisible({ timeout: 45_000 });
    await second.getByTestId("session-question-yes-0").click();

    await expect(b.page.getByTestId("receive-offer-0")).toBeVisible({ timeout: 45_000 });
    await b.page.getByTestId("receive-accept-0").click();
    await expect(page.getByTestId("share-send-path")).toHaveAttribute("data-path", "relayed", {
      timeout: 45_000,
    });
    await expect(page.getByTestId("share-send-path")).toContainText("Relayed");
    await expect(b.page.getByTestId("receiving-path-0")).toHaveAttribute("data-path", "relayed");
    await expect
      .poll(
        () =>
          b.page.evaluate(() => (globalThis as unknown as Hooks).__postapadSessionTest.stalled()),
        {
          timeout: 45_000,
        },
      )
      .toBe(true);
    expect(relay.binaryFrames).toBeGreaterThan(0);
    await expect(page.getByTestId("session-question-0")).toHaveCount(0);
    await expect(b.page.getByTestId("session-question-0")).toHaveCount(0);
    expect(b.problems).toEqual([]);
    await b.ctx.close();
  });
  test("a relay that refuses the forwarder ends the send with a clear message and Retry", async ({
    page,
    browser,
  }) => {
    test.setTimeout(120_000);
    const relay = new FakeRelay({ forward: true, forwardError: "quota-exceeded" });
    await device(page, relay);
    const b = await secondDevice(browser, relay);
    await pair(page, b.page);
    for (const p of [page, b.page])
      await p.evaluate(() =>
        (globalThis as unknown as Hooks).__postapadSessionTest.disableDirect(),
      );
    await newNote(page, "# Far\naway\n");
    await openReceive(b.page);
    await sendAll(page);

    const asked = (p: Page) => p.getByTestId("session-question-0").count();
    await expect
      .poll(async () => (await asked(page)) + (await asked(b.page)), { timeout: 45_000 })
      .toBeGreaterThan(0);
    const first = (await asked(page)) > 0 ? page : b.page;
    await first.getByTestId("session-question-yes-0").click();
    // The relay refuses the first forwarded frame, so the session ends before the other side is asked.
    await expect(page.getByTestId("share-send")).toHaveAttribute("data-status", "failed", {
      timeout: 60_000,
    });
    await expect(page.getByTestId("share-send-status")).toContainText("data allowance");
    await expect(page.getByTestId("share-send-retry")).toBeVisible();
    await b.ctx.close();
  });
});

test("the IndexedDB transfer store keeps the transfer store contract", async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadSessionTest" in globalThis, undefined, {
    timeout: 30_000,
  });
  const broken = await page.evaluate(() =>
    (globalThis as unknown as Hooks).__postapadSessionTest.transferStoreContract(),
  );
  expect(broken).toEqual([]);
});
