// Settings > AI: the only AI surface while AI is off; keys stay out of storage; bad endpoints say why; a fake
// provider (stubbed at the context, no real network) answers list-models and test-connection. Chromium only.
import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { openSettingsCategory } from "./support/settings";

const KEY = "postapad:settings";
const HOST = "https://llm.example.test";
const SECRET = "sk-e2e-secret-key-1234567890";

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
});

async function openSettings(page: Page) {
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await openSettingsCategory(page, "ai");
  await expect(page.getByTestId("settings-ai")).toBeVisible();
}

/** Settings > AI > Open: the AI settings window, where providers are managed. */
async function openProviders(page: Page) {
  await page.getByTestId("settings-ai-open").click();
  await expect(page.getByTestId("ai-params")).toBeVisible();
}

/** The window with one provider chosen and its address/key/connection block open. */
async function openProvider(page: Page, id: string) {
  await openProviders(page);
  await page.getByTestId(`ai-params-provider-${id}`).click();
  const manage = page.getByTestId("ai-params-manage");
  if ((await manage.getAttribute("open")) === null) await manage.locator("summary").click();
  await expect(page.getByTestId(`ai-provider-${id}`)).toBeVisible();
}

/** The window with the add-provider form showing (it is always open while there is no provider yet). */
async function openAddProvider(page: Page) {
  await openProviders(page);
  const more = page.getByTestId("ai-params-addprovider");
  if ((await more.count()) > 0) await more.locator("summary").click();
  await expect(page.getByTestId("ai-add-provider")).toBeVisible();
}

/** Closes the AI settings window (nothing unsaved in these tests) and goes back to Settings. */
async function closeProviders(page: Page) {
  await page.getByTestId("ai-params-cancel").click();
  await expect(page.getByTestId("ai-params")).toBeHidden();
}

/** Answers the fake provider; every other remote host is refused so a stray request fails the test. */
async function fakeProvider(context: BrowserContext, opts: { status?: number } = {}) {
  const seen: { url: string; method: string; auth: string | undefined }[] = [];
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
  };
  await context.route(
    (url) => url.hostname !== "localhost",
    (route) => {
      const r = route.request();
      if (new URL(r.url()).origin !== HOST) return route.abort();
      if (r.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
      seen.push({ url: r.url(), method: r.method(), auth: r.headers()["authorization"] });
      if (opts.status && opts.status !== 200) {
        return route.fulfill({ status: opts.status, headers: cors, body: "{}" });
      }
      if (r.url().endsWith("/models")) {
        return route.fulfill({
          status: 200,
          headers: { ...cors, "content-type": "application/json" },
          body: JSON.stringify({ data: [{ id: "tiny-1" }, { id: "tiny-2" }] }),
        });
      }
      const sse =
        `data: ${JSON.stringify({ choices: [{ delta: { content: "OK" } }] })}\n\n` +
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n` +
        "data: [DONE]\n\n";
      return route.fulfill({
        status: 200,
        headers: { ...cors, "content-type": "text/event-stream" },
        body: sse,
      });
    },
  );
  return seen;
}

async function seedProvider(page: Page, model: string | null = null) {
  await page.addInitScript(
    ({ k, ai }: { k: string; ai: unknown }) => {
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      const cur = JSON.parse(localStorage.getItem(k) ?? "{}") as Record<string, unknown>;
      localStorage.setItem(k, JSON.stringify({ ...cur, ai }));
    },
    {
      k: KEY,
      ai: {
        enabled: true,
        providers: [
          {
            id: "fake",
            name: "Fake",
            kind: "openai-compatible",
            baseUrl: `${HOST}/v1`,
            model,
          },
        ],
      },
    },
  );
}

test("AI off: no AI UI outside Settings > AI, and nothing leaves the page", async ({
  page,
  context,
}) => {
  const external: string[] = [];
  context.on("request", (r) => {
    if (new URL(r.url()).hostname !== "localhost") external.push(r.url());
  });
  await page.goto("/");
  await expect(page.getByTestId("editor-pane")).toBeVisible();
  await expect(page.locator("body")).not.toContainText(/\bAI\b/);
  await expect(page.getByTestId("settings-ai")).toHaveCount(0);

  await openSettings(page);
  await expect(page.getByTestId("settings-ai-enabled")).not.toBeChecked();
  await page.keyboard.press("Escape");
  await expect(page.locator("body")).not.toContainText(/\bAI\b/);
  expect(external).toEqual([]);
});

test("an invalid endpoint shows the reason and adds nothing", async ({ page }) => {
  await page.goto("/");
  await openSettings(page);
  await openAddProvider(page);
  await page.getByTestId("ai-add-preset").selectOption("custom");
  await page.getByTestId("ai-add-url").fill("http://192.168.1.5:8080/v1");
  await page.getByTestId("ai-add").click();
  await expect(page.getByTestId("ai-add-error")).toContainText(
    "Use the desktop app or an https address",
  );
  await page.getByTestId("ai-add-url").fill("http://example.com/v1");
  await page.getByTestId("ai-add").click();
  await expect(page.getByTestId("ai-add-error")).toContainText("https");
  const providers = await page.evaluate(
    (k) => (JSON.parse(localStorage.getItem(k) ?? "{}").ai?.providers ?? []).length,
    KEY,
  );
  expect(providers).toBe(0);
});

test("a provider added in the session asks for a reload once AI is on", async ({ page }) => {
  await page.goto("/");
  await openSettings(page);
  await openAddProvider(page);
  await page.getByTestId("ai-add-preset").selectOption("custom");
  await page.getByTestId("ai-add-url").fill(`${HOST}/v1`);
  await page.getByTestId("ai-add").click();
  await expect(page.getByTestId("ai-provider-custom")).toBeVisible(); // the new provider is shown at once
  await expect(page.getByTestId("ai-custom-reload")).toContainText("quick reload");
  await closeProviders(page);
  await page.getByTestId("settings-ai-enabled").check();
  await expect(page.getByTestId("settings-ai-disclosure")).toContainText("llm.example.test");
});

test("key, models and test connection against a fake provider; the key never reaches storage", async ({
  page,
  context,
}) => {
  const seen = await fakeProvider(context);
  await seedProvider(page);
  await page.goto("/");
  await openSettings(page);
  await openProvider(page, "fake");

  const key = page.getByTestId("ai-fake-key");
  await expect(page.getByTestId("ai-fake-key-status")).toContainText("not set");
  await expect(key).toHaveAttribute("autocomplete", "off");
  await expect(key).not.toHaveAttribute("type", "password");
  await expect(page.getByTestId("ai-fake-remember")).not.toBeChecked();
  await key.fill(SECRET);
  await page.getByTestId("ai-fake-key-save").click();
  await expect(page.getByTestId("ai-fake-key-status")).toContainText("stored");
  await expect(key).toHaveValue(""); // a stored key is never echoed

  await page.getByTestId("ai-fake-list-models").click();
  await expect(page.getByTestId("ai-fake-models-result")).toContainText("2 models");
  await page.getByTestId("ai-fake-model").fill("tiny-1");
  await page.getByTestId("ai-fake-model").blur();
  await page.getByTestId("ai-fake-test").click();
  await expect(page.getByTestId("ai-fake-test-result")).toHaveAttribute("data-kind", "ok");
  expect(seen.some((s) => s.auth === `Bearer ${SECRET}`)).toBe(true);

  const stored = await page.evaluate(() => {
    const dump = (s: Storage) =>
      Object.keys(s)
        .map((k) => `${k}=${s.getItem(k)}`)
        .join("\n");
    return dump(localStorage) + "\n" + dump(sessionStorage);
  });
  expect(stored).not.toContain(SECRET);
  expect(stored).toContain("tiny-1");

  await page.getByTestId("ai-fake-key-remove").click();
  await expect(page.getByTestId("ai-fake-key-status")).toContainText("not set");
});

test("a rejected key shows the error kind", async ({ page, context, allowProblems }) => {
  const problems = allowProblems(); // the browser logs the 401 itself
  await fakeProvider(context, { status: 401 });
  await seedProvider(page, "tiny-1");
  await page.goto("/");
  await openSettings(page);
  await openProvider(page, "fake");
  await page.getByTestId("ai-fake-test").click();
  await expect(page.getByTestId("ai-fake-test-result")).toHaveAttribute("data-kind", "auth");
  expect(problems.csp).toEqual([]);
});

test("a provider can be edited in place; a new origin clears the key; skills pick a provider", async ({
  page,
  context,
}) => {
  await fakeProvider(context);
  await seedProvider(page, "tiny-1");
  await page.goto("/");
  await openSettings(page);
  await openProvider(page, "fake");
  const stored = () =>
    page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? "{}").ai, KEY) as Promise<{
      providers: { name: string; baseUrl: string; model: string | null }[];
      tasks?: Record<string, { provider: string; model: string | null }>;
    }>;

  await page.getByTestId("ai-fake-edit").click();
  await page.getByTestId("ai-fake-edit-name").fill("Renamed");
  await page.getByTestId("ai-fake-edit-url").fill(`${HOST}/v2`);
  await page.getByTestId("ai-fake-edit-save").click();
  await expect(page.getByTestId("ai-provider-fake").locator("h4")).toHaveText("Renamed");
  await expect(page.getByTestId("ai-fake-edit-note")).toHaveCount(0); // same origin: key kept
  expect((await stored()).providers[0]).toMatchObject({ baseUrl: `${HOST}/v2`, model: "tiny-1" });

  await page.getByTestId("ai-fake-edit").click();
  await page.getByTestId("ai-fake-edit-url").fill("http://example.com/v1");
  await page.getByTestId("ai-fake-edit-save").click();
  await expect(page.getByTestId("ai-fake-edit-error")).toContainText("https");

  await page.getByTestId("ai-fake-edit-url").fill("https://other.example.test/v1");
  await page.getByTestId("ai-fake-edit-save").click();
  await expect(page.getByTestId("ai-fake-edit-note")).toContainText("key was removed");
  await expect(page.getByTestId("ai-fake-reload")).toBeVisible();
  await closeProviders(page);

  await page.getByTestId("ai-skill-organize-provider").selectOption("fake");
  await page.getByTestId("ai-skill-organize-model").fill("tiny-2");
  await page.getByTestId("ai-skill-organize-model").blur();
  await expect
    .poll(async () => (await stored()).tasks?.organize)
    .toEqual({
      provider: "fake",
      model: "tiny-2",
    });
  await page.getByTestId("ai-skill-organize-provider").selectOption("default");
  await expect.poll(async () => (await stored()).tasks?.organize).toBeUndefined();
});

for (const style of ["cubical", "classic"]) {
  test(`${style}: the add-provider block is in flow and the footer does not cover it`, async ({
    page,
    context,
  }) => {
    await fakeProvider(context);
    await page.addInitScript(
      ({ k, uiStyle }: { k: string; uiStyle: string }) => {
        const cur = JSON.parse(localStorage.getItem(k) ?? "{}") as Record<string, unknown>;
        localStorage.setItem(k, JSON.stringify({ ...cur, uiStyle }));
      },
      { k: KEY, uiStyle: style },
    );
    await seedProvider(page);
    await page.goto("/");
    await openSettings(page);
    await openAddProvider(page);
    const block = page.getByTestId("ai-add-provider");
    await block.scrollIntoViewIfNeeded();
    await expect(block).toHaveCSS("position", "static");
    await expect(block.locator(".dialog-actions")).toHaveCSS("position", "static");

    // The window's footer never covers content: the add button, scrolled into view, ends above it and is clickable.
    const footer = page.locator(".ai-params-actions");
    const addBtn = page.getByTestId("ai-add");
    await addBtn.scrollIntoViewIfNeeded();
    const t = (await addBtn.boundingBox())!;
    const fb = (await footer.boundingBox())!;
    expect(t.y + t.height).toBeLessThanOrEqual(fb.y + 0.5);
    const hit = await addBtn.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === el;
    });
    expect(hit).toBe(true);
  });
}

test("a new server needs a reload: notice after Add, every window saves, then Test connection works", async ({
  page,
  context,
}) => {
  await fakeProvider(context);
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await page.getByTestId("new-note").click();
  const ids = () =>
    page.evaluate(() =>
      (globalThis as unknown as { __postapadTest: { ids(): string[] } }).__postapadTest.ids(),
    );
  await expect.poll(async () => (await ids()).length).toBe(1);
  const id = (await ids())[0]!;

  // A second window edits the note; its text is not saved yet when the reload starts.
  const other = await context.newPage();
  await other.goto(`/?view=note&note=${id}`);
  const typed = other.locator(".editor-host .cm-content");
  await expect(typed).toHaveAttribute("contenteditable", "true");
  await typed.click();
  await other.keyboard.type("typed before reload");

  await openSettings(page);
  await page.getByTestId("settings-ai-enabled").check();
  await openAddProvider(page);
  await page.getByTestId("ai-add-preset").selectOption("custom");
  await page.getByTestId("ai-add-url").fill(`${HOST}/v1`);
  await page.getByTestId("ai-add").click();
  const notice = page.getByTestId("ai-custom-reload"); // the new provider is shown, with its notice
  await expect(notice).toContainText("quick reload");
  await expect(notice).toContainText("every window");
  await page.getByTestId("ai-custom-test").click(); // no error text, the same notice
  await expect(page.getByTestId("ai-custom-test-result")).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("(reload)");

  const reloaded = page.waitForEvent("load");
  await page.getByTestId("ai-custom-reload-button").click();
  await reloaded;
  await other.close();

  const check = await context.newPage();
  await check.goto(`/?view=note&note=${id}`);
  await expect(check.locator(".editor-host .cm-content")).toContainText("typed before reload");

  // The AI settings window comes back by itself, at the provider that asked for the reload.
  await expect(page.getByTestId("ai-provider-custom")).toBeInViewport();
  await expect(page.getByTestId("ai-custom-reload")).toHaveCount(0);
  await page.getByTestId("ai-custom-key").fill(SECRET);
  await page.getByTestId("ai-custom-key-save").click();
  await expect(page.getByTestId("ai-custom-key-status")).toContainText("stored");
  await page.getByTestId("ai-custom-model").fill("tiny-1");
  await page.getByTestId("ai-custom-model").blur();
  await page.getByTestId("ai-custom-test").click();
  await expect(page.getByTestId("ai-custom-test-result")).toHaveAttribute("data-kind", "ok");
});
