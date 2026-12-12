// A live note between two paired devices end to end: two browser contexts pair through the in-memory relay
// (fake-relay.ts), one shares a note live from the Notes menu, the other joins from the invitation. Both edit and see
// each other's text; the owner blocks others' edits; in exclusive mode the guest asks for a turn and the owner hands
// it over; an edit the hub refuses (typed while the link held it, sent after the block) becomes a `Conflict:` note on
// the guest. Chromium only (WebRTC between two headless contexts).
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { FakeRelay, RELAY_URL } from "./fake-relay";
import { openSettingsCategory } from "./support/settings";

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

interface LiveHook {
  hostText(noteId: string): string | null;
  guestText(): string | null;
  guestLive(): boolean;
  holdGuestOutgoing(on: boolean): void;
  hostMode(noteId: string): string | null;
  holdHostStart(on: boolean): void;
  hostStartHeld(): boolean;
}

type Hooks = { __postapadTest: NotesHook; __postapadLiveTest: LiveHook };

async function device(page: Page, relay: FakeRelay, receive: boolean): Promise<void> {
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
  await page.waitForFunction(
    () => "__postapadTest" in globalThis && "__postapadLiveTest" in globalThis,
    undefined,
    { timeout: 30_000 },
  );
}

/** The guest device; it listens for shares while the app is open. */
async function guestDevice(
  browser: Browser,
  relay: FakeRelay,
): Promise<{ ctx: BrowserContext; page: Page; problems: string[] }> {
  const baseURL = test.info().project.use.baseURL;
  const ctx = await browser.newContext({ baseURL });
  const page = await ctx.newPage();
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(m.text());
  });
  await device(page, relay, true);
  return { ctx, page, problems };
}

async function openSettings(page: Page): Promise<void> {
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("settings-dialog")).toBeVisible();
  await openSettingsCategory(page, "sharing");
}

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
  await expect(page.locator(".editor-host .cm-content")).toContainText(body.split("\n")[1]!);
  return id;
}

/** Notes > Share live…, the given mode, anyone paired, Start. */
async function shareLive(page: Page, mode: "co-edit" | "exclusive"): Promise<void> {
  await page.getByRole("menuitem", { name: "Notes" }).click();
  await page.getByRole("menuitem", { name: /Share live/ }).click();
  await expect(page.getByTestId("share-live-dialog")).toBeVisible();
  await page.getByTestId(`share-mode-${mode}`).check();
  await page.getByTestId("share-who-link").check();
  await page.getByTestId("share-start").click();
  await expect(page.getByTestId("live-host-strip")).toBeVisible();
}

/** The guest takes the invitation and waits until its replica is live. */
async function join(page: Page): Promise<void> {
  await expect(page.getByTestId("live-invite")).toBeVisible({ timeout: 45_000 });
  await page.getByTestId("live-join").click();
  await expect(page.getByTestId("live-guest")).toBeVisible();
  await expect
    .poll(
      () => page.evaluate(() => (globalThis as unknown as Hooks).__postapadLiveTest.guestLive()),
      { timeout: 45_000 },
    )
    .toBe(true);
}

const hostText = (page: Page, id: string) =>
  page.evaluate((i) => (globalThis as unknown as Hooks).__postapadLiveTest.hostText(i), id);
const guestText = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as Hooks).__postapadLiveTest.guestText());
const hostEditor = (page: Page) => page.locator(".editor-host .cm-content");
const guestEditor = (page: Page) => page.getByTestId("live-guest-editor").locator(".cm-content");

async function typeAtEnd(page: Page, editor: ReturnType<typeof hostEditor>, text: string) {
  await editor.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(text);
}

test.describe("live note between paired devices", () => {
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== "chromium", "Chromium only");
  });

  test("both edit, the owner blocks others' edits, and the note file is written by the host", async ({
    page,
    browser,
  }) => {
    test.setTimeout(150_000);
    const relay = new FakeRelay();
    await device(page, relay, false);
    const b = await guestDevice(browser, relay);
    await pair(page, b.page);

    const id = await newNote(page, "# Live\nfirst line\n");
    await shareLive(page, "co-edit");
    await join(b.page);
    await expect(guestEditor(b.page)).toContainText("first line");

    // Guest → host.
    await typeAtEnd(b.page, guestEditor(b.page), "from the guest");
    await expect.poll(() => hostText(page, id)).toContain("from the guest");
    await expect(hostEditor(page)).toContainText("from the guest");

    // Host → guest, Korean included.
    await typeAtEnd(page, hostEditor(page), " 안녕");
    await expect.poll(() => guestText(b.page)).toContain(" 안녕");
    await expect(guestEditor(b.page)).toContainText("안녕");

    // The host's vault gets the shared text; the guest's vault does not get the note.
    await expect
      .poll(() => page.evaluate((i) => (globalThis as unknown as Hooks).__postapadTest.text(i), id))
      .toContain("from the guest");
    expect(
      await b.page.evaluate(() => (globalThis as unknown as Hooks).__postapadTest.ids()),
    ).not.toContain(id);

    // Block: the guest becomes read-only with a notice; unblock restores it.
    await page.getByTestId("policy-block-toggle").check();
    await expect(b.page.getByTestId("banner-policy-readonly")).toBeVisible();
    await expect(guestEditor(b.page)).toHaveAttribute("contenteditable", "false");
    await page.getByTestId("policy-block-toggle").uncheck();
    await expect(b.page.getByTestId("banner-policy-readonly")).toHaveCount(0);
    await expect(guestEditor(b.page)).toHaveAttribute("contenteditable", "true");

    // Stop: the guest is told and can still keep a copy.
    await page.getByTestId("live-stop").click();
    await expect(page.getByTestId("live-host-strip")).toHaveCount(0);
    await expect(b.page.getByTestId("live-guest-status")).toBeVisible();
    const before = await b.page.evaluate(
      () => (globalThis as unknown as Hooks).__postapadTest.ids().length,
    );
    await b.page.getByTestId("live-save-copy").click();
    await expect
      .poll(() =>
        b.page.evaluate(() => (globalThis as unknown as Hooks).__postapadTest.ids().length),
      )
      .toBe(before + 1);
    await b.page.getByTestId("live-leave").click();
    await expect(b.page.getByTestId("live-guest")).toHaveCount(0);
    expect(b.problems).toEqual([]);
    await b.ctx.close();
  });

  test("what the owner types while sharing starts is kept, next to an outside change", async ({
    page,
    browser,
  }) => {
    test.setTimeout(150_000);
    const relay = new FakeRelay();
    await device(page, relay, false);
    const b = await guestDevice(browser, relay);
    await pair(page, b.page);

    const id = await newNote(page, "# Typing\nfirst line\n");
    const notesBefore = await page.evaluate(() =>
      (globalThis as unknown as Hooks).__postapadTest.ids(),
    );
    // The hub start is held after the editor stopped saving the note, as on a slow device.
    await page.evaluate(() =>
      (globalThis as unknown as Hooks).__postapadLiveTest.holdHostStart(true),
    );
    await page.getByRole("menuitem", { name: "Notes" }).click();
    await page.getByRole("menuitem", { name: /Share live/ }).click();
    await page.getByTestId("share-mode-co-edit").check();
    await page.getByTestId("share-who-link").check();
    await page.getByTestId("share-start").click();
    await expect
      .poll(() =>
        page.evaluate(() => (globalThis as unknown as Hooks).__postapadLiveTest.hostStartHeld()),
      )
      .toBe(true);
    // The owner keeps typing, and another writer changes the title line on disk meanwhile.
    await typeAtEnd(page, hostEditor(page), "typed while starting");
    await page.evaluate(
      (i) =>
        (globalThis as unknown as Hooks).__postapadTest.setBody(
          i,
          "# Typing outside\nfirst line\n",
        ),
      id,
    );
    await page.evaluate(() =>
      (globalThis as unknown as Hooks).__postapadLiveTest.holdHostStart(false),
    );
    await expect(page.getByTestId("live-host-strip")).toBeVisible();

    const want = "# Typing outside\nfirst line\ntyped while starting";
    await expect.poll(() => hostText(page, id)).toContain(want);
    await expect(hostEditor(page)).toContainText("typed while starting");
    await expect(hostEditor(page)).toContainText("Typing outside");
    await expect
      .poll(() => page.evaluate((i) => (globalThis as unknown as Hooks).__postapadTest.text(i), id))
      .toContain(want);
    // Nothing overlapped: no Conflict copy.
    expect(
      await page.evaluate(() => (globalThis as unknown as Hooks).__postapadTest.ids()),
    ).toEqual(notesBefore);

    await join(b.page);
    await expect(guestEditor(b.page)).toContainText("typed while starting");
    expect(b.problems).toEqual([]);
    await b.ctx.close();
  });

  test("exclusive mode: the guest asks for a turn and the owner hands it over", async ({
    page,
    browser,
  }) => {
    test.setTimeout(150_000);
    const relay = new FakeRelay();
    await device(page, relay, false);
    const b = await guestDevice(browser, relay);
    await pair(page, b.page);

    const id = await newNote(page, "# Turns\nowner first\n");
    await shareLive(page, "exclusive");
    expect(
      await page.evaluate(
        (i) => (globalThis as unknown as Hooks).__postapadLiveTest.hostMode(i),
        id,
      ),
    ).toBe("exclusive");
    await join(b.page);

    // The owner holds the pen: the guest reads and may ask.
    await expect(b.page.getByTestId("banner-policy-readonly")).toBeVisible();
    await b.page.getByTestId("policy-ask").click();
    await expect(b.page.getByTestId("policy-waiting")).toBeVisible();
    await expect(page.getByTestId("banner-policy-ask")).toBeVisible({ timeout: 30_000 });

    // A withdrawn ask clears on the owner's side.
    await b.page.getByTestId("policy-cancel-ask").click();
    await expect(page.getByTestId("banner-policy-ask")).toHaveCount(0);

    await b.page.getByTestId("policy-ask").click();
    await expect(page.getByTestId("banner-policy-ask")).toBeVisible({ timeout: 30_000 });
    await page.getByTestId("policy-accept").click();
    await expect(b.page.getByTestId("banner-policy-readonly")).toHaveCount(0);
    await expect(page.getByTestId("banner-policy-readonly")).toBeVisible();

    await typeAtEnd(b.page, guestEditor(b.page), "guest's turn");
    await expect.poll(() => hostText(page, id)).toContain("guest's turn");
    expect(b.problems).toEqual([]);
    await b.ctx.close();
  });

  test("an edit refused after a block is kept as a Conflict copy on the guest", async ({
    page,
    browser,
  }) => {
    test.setTimeout(150_000);
    const relay = new FakeRelay();
    await device(page, relay, false);
    const b = await guestDevice(browser, relay);
    await pair(page, b.page);

    const id = await newNote(page, "# Refused\nshared line\n");
    await shareLive(page, "co-edit");
    await join(b.page);
    await expect(guestEditor(b.page)).toContainText("shared line");
    const notesBefore = await b.page.evaluate(() =>
      (globalThis as unknown as Hooks).__postapadTest.ids(),
    );

    // The guest types while its outgoing changes are held, as on a link that stalled.
    await b.page.evaluate(() =>
      (globalThis as unknown as Hooks).__postapadLiveTest.holdGuestOutgoing(true),
    );
    await typeAtEnd(b.page, guestEditor(b.page), "typed during the stall");
    await page.getByTestId("policy-block-toggle").check();
    await expect(b.page.getByTestId("banner-policy-readonly")).toBeVisible();
    await b.page.evaluate(() =>
      (globalThis as unknown as Hooks).__postapadLiveTest.holdGuestOutgoing(false),
    );

    // The hub refuses it; the guest's replica goes back to the shared text and the typed text is a separate note.
    await expect.poll(() => guestText(b.page)).not.toContain("typed during the stall");
    expect(await hostText(page, id)).not.toContain("typed during the stall");
    await expect
      .poll(async () => {
        const ids = await b.page.evaluate(() =>
          (globalThis as unknown as Hooks).__postapadTest.ids(),
        );
        const fresh = ids.filter((i) => !notesBefore.includes(i));
        const texts = await Promise.all(
          fresh.map((i) =>
            b.page.evaluate((x) => (globalThis as unknown as Hooks).__postapadTest.text(x), i),
          ),
        );
        return texts.filter((x) => x.includes("Conflict:") && x.includes("typed during the stall"))
          .length;
      })
      .toBe(1);
    expect(b.problems).toEqual([]);
    await b.ctx.close();
  });
});
