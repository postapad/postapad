// AI panel, AI menu and shortcuts (Chromium only). The provider is a fake HTTPS host answered by a context route:
// no real network. With AI off there is no AI menu, panel, dialog or shortcut; with AI on a prompt streams into a job
// card, can be cancelled, and "What was sent" shows the exact request without the key.
import type { BrowserContext, Page, Route } from "@playwright/test";
import { expect, test } from "./fixtures";

const KEY = "postapad:settings";
const SECRET = "sk-test-secret-123";
const HOST = "https://llm.example.test";

interface Hook {
  setKey(id: string, key: string): Promise<void>;
  startAiJob(o: unknown): Promise<string | null>;
}

const sse = (events: unknown[]): string =>
  events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
const delta = (d: Record<string, string>) => ({ choices: [{ index: 0, delta: d }] });
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
};

interface Fake {
  seen: { auth: string | undefined; body: string }[];
  held: Route[];
}

/** The fake provider: `hold` keeps prompt requests open (a running job), otherwise a streamed answer is returned. */
async function fakeProvider(context: BrowserContext, hold: boolean): Promise<Fake> {
  const fake: Fake = { seen: [], held: [] };
  await context.route(`${HOST}/**`, async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    // A job first asks the server for the model's context size (GET); that is answered at once and is not a prompt.
    if (req.method() === "GET") {
      return route.fulfill({
        status: 200,
        headers: { ...CORS, "content-type": "application/json" },
        body: JSON.stringify({ data: [{ id: "fake-model" }] }),
      });
    }
    fake.seen.push({ auth: req.headers().authorization, body: req.postData() ?? "" });
    if (hold) {
      fake.held.push(route);
      return;
    }
    return route.fulfill({
      status: 200,
      headers: { ...CORS, "content-type": "text/event-stream" },
      body: sse([
        delta({ reasoning_content: "thinking it over" }),
        delta({ content: "Hello " }),
        delta({ content: "world" }),
      ]),
    });
  });
  return fake;
}

async function seedAi(page: Page, ai: unknown): Promise<void> {
  await page.addInitScript(
    ({ k, ai: a }: { k: string; ai: unknown }) => {
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      const cur = JSON.parse(localStorage.getItem(k) ?? "{}") as Record<string, unknown>;
      localStorage.setItem(k, JSON.stringify({ ...cur, ai: a }));
    },
    { k: KEY, ai },
  );
}

const provider = {
  id: "p1",
  name: "Fake",
  kind: "openai-compatible",
  baseUrl: `${HOST}/v1`,
  model: "fake-model",
};
const aiOn = { enabled: true, providers: [provider], defaultProvider: "p1" };

async function boot(page: Page): Promise<void> {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadAi" in globalThis);
  await page.evaluate(
    (s) => (globalThis as unknown as { __postapadAi: Hook }).__postapadAi.setKey("p1", s),
    SECRET,
  );
}

async function ask(page: Page, prompt: string): Promise<void> {
  await page.keyboard.press("Control+Shift+Y");
  await expect(page.getByTestId("ai-dialog")).toBeVisible();
  await page.getByTestId("ai-prompt").fill(prompt);
  await page.getByTestId("ai-run").click();
  await expect(page.getByTestId("ai-dialog")).toBeHidden();
}

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
});

test("AI off: no AI menu, panel, dialog or shortcut", async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await expect(page.getByTestId("menu-view")).toBeVisible();
  await expect(page.getByTestId("menu-ai")).toHaveCount(0);
  await page.keyboard.press("Control+Shift+L");
  await page.keyboard.press("Control+Shift+Y");
  await expect(page.getByTestId("ai-panel")).toHaveCount(0);
  await expect(page.getByTestId("ai-dialog")).toHaveCount(0);
  await page.keyboard.press("Shift+?");
  await expect(page.getByTestId("shortcuts-dialog")).toBeVisible();
  await expect(page.getByTestId("shortcuts-dialog")).not.toContainText("AI");
});

test("AI on: a prompt streams into a job card; reasoning is collapsed; what was sent has no key", async ({
  page,
  context,
}) => {
  const fake = await fakeProvider(context, false);
  await seedAi(page, aiOn);
  await boot(page);
  await expect(page.getByTestId("menu-ai")).toBeVisible();
  await expect(page.getByTestId("ai-panel")).toHaveCount(0); // hidden until toggled

  await page.keyboard.press("Control+Shift+L");
  await expect(page.getByTestId("ai-panel")).toBeVisible();
  await expect(page.getByTestId("ai-empty")).toBeVisible();

  await page.getByTestId("ai-ask").click();
  await page.getByTestId("ai-prompt").fill("Say hello");
  await page.getByTestId("ai-run").click();

  const card = page.getByTestId("ai-job").first();
  await expect(card.getByTestId("ai-job-text")).toHaveText("Hello world");
  await expect(card.getByTestId("ai-job-status")).toHaveAttribute("data-state", "done");
  const reasoning = card.getByTestId("ai-job-reasoning");
  await expect(reasoning).toBeVisible();
  expect(await reasoning.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);
  await reasoning.locator("summary").click();
  await expect(reasoning).toContainText("thinking it over");

  const sent = card.getByTestId("ai-job-sent");
  await sent.locator("summary").click();
  const body = await sent.getByTestId("ai-job-sent-body").innerText();
  expect(body).toContain("Say hello");
  expect(body).toContain("fake-model");
  expect(body).not.toContain(SECRET);
  expect(await page.getByTestId("ai-panel").innerText()).not.toContain(SECRET);

  // The request did carry the key to the provider, and the stored settings never hold it.
  expect(fake.seen).toHaveLength(1);
  expect(fake.seen[0]!.auth).toBe(`Bearer ${SECRET}`);
  expect(await page.evaluate((k) => localStorage.getItem(k) ?? "", KEY)).not.toContain(SECRET);

  // Remove and close.
  await card.getByTestId("ai-job-remove").click();
  await expect(page.getByTestId("ai-empty")).toBeVisible();
  await page.getByTestId("ai-close").click();
  await expect(page.getByTestId("ai-panel")).toHaveCount(0);
});

test("AI on: a running job can be cancelled and retried", async ({ page, context }) => {
  const fake = await fakeProvider(context, true);
  await seedAi(page, aiOn);
  await boot(page);
  await page.keyboard.press("Control+Shift+L");
  await ask(page, "Take your time");

  const card = page.getByTestId("ai-job").first();
  await expect(card.getByTestId("ai-job-status")).toHaveAttribute("data-state", "running");
  await expect(page.getByTestId("ai-running-count")).toContainText("1");
  await card.getByTestId("ai-job-cancel").click();
  await expect(card.getByTestId("ai-job-status")).toHaveAttribute("data-state", "cancelled");
  await expect(card.getByTestId("ai-job-retry")).toBeVisible();

  await card.getByTestId("ai-job-retry").click();
  await expect(card.getByTestId("ai-job-status")).toHaveAttribute("data-state", "running");
  expect(fake.seen.length).toBe(2);
  await card.getByTestId("ai-job-cancel").click();
  await expect(card.getByTestId("ai-job-status")).toHaveAttribute("data-state", "cancelled");
});

test("AI on, 'Ask each time': startAiJob opens a picker first", async ({ page, context }) => {
  await fakeProvider(context, false);
  await seedAi(page, { ...aiOn, defaultProvider: null });
  await boot(page);
  await page.keyboard.press("Control+Shift+L");

  const idPromise = page.evaluate(() =>
    (globalThis as unknown as { __postapadAi: Hook }).__postapadAi.startAiJob({
      prompt: "From a skill",
      context: { noteId: null, text: "" },
    }),
  );
  await expect(page.getByTestId("ai-dialog")).toBeVisible();
  await expect(page.getByTestId("ai-provider")).toHaveValue("p1");
  await page.getByTestId("ai-run").click();
  const id = await idPromise;
  expect(id).toMatch(/^job-/);
  await expect(page.getByTestId("ai-job").first().getByTestId("ai-job-text")).toHaveText(
    "Hello world",
  );

  // Dismissing the picker starts nothing.
  const none = page.evaluate(() =>
    (globalThis as unknown as { __postapadAi: Hook }).__postapadAi.startAiJob({
      prompt: "Never mind",
      context: { noteId: null, text: "" },
    }),
  );
  await expect(page.getByTestId("ai-dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  expect(await none).toBeNull();
  await expect(page.getByTestId("ai-job")).toHaveCount(1);
});
