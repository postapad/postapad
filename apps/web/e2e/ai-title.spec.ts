// The Title skill with a fake provider (Chromium only, no real network): the button suggests titles that change the
// note only on Use (one undo step), the automatic mode is off by default and, when on, asks once after an edited
// untitled note is left, and a dismissed note is not asked again.
import type { BrowserContext, Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";

const KEY = "postapad:settings";
const HOST = "https://llm.example.test";
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
};
const LONG =
  "Yesterday we talked about the budget for next year and agreed to hire two more people in spring.";
const ANSWER = '{"title":"Hiring plan","alternatives":["Budget talk","Spring hires"]}';

interface EditorHook {
  getValue(): string;
  setValue(text: string): void;
}
const seen = { requests: 0, last: "" };

async function fakeProvider(context: BrowserContext): Promise<void> {
  seen.requests = 0;
  seen.last = "";
  await context.route(`${HOST}/**`, async (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers: CORS });
    // A job first asks the server for the model's context size (GET); that is answered at once and is not a prompt.
    if (route.request().method() === "GET")
      return route.fulfill({
        status: 200,
        headers: { ...CORS, "content-type": "application/json" },
        body: JSON.stringify({ data: [{ id: "fake-model" }] }),
      });
    seen.requests++;
    seen.last = route.request().postData() ?? "";
    const chunk = { choices: [{ index: 0, delta: { content: ANSWER } }] };
    return route.fulfill({
      status: 200,
      headers: { ...CORS, "content-type": "text/event-stream" },
      body: `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,
    });
  });
}

const value = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.getValue(),
  );
async function palette(page: Page, query: string): Promise<void> {
  await page.keyboard.press("Control+Shift+P");
  const box = page.getByRole("dialog").getByRole("combobox");
  await box.fill(query);
  await page.keyboard.press("Enter");
}
async function typeNote(page: Page, text: string): Promise<void> {
  await page.locator(".editor-host .cm-content").click();
  await page.keyboard.type(text);
  await expect.poll(() => value(page)).toContain(text.slice(0, 12));
}
async function setup(
  page: Page,
  context: BrowserContext,
  ai: Record<string, unknown> = {},
): Promise<void> {
  await fakeProvider(context);
  await stampsOff(page);
  await page.addInitScript(
    ({ k, ai }: { k: string; ai: unknown }) => {
      (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      const cur = JSON.parse(localStorage.getItem(k) ?? "{}") as Record<string, unknown>;
      localStorage.setItem(k, JSON.stringify({ ...cur, ai }));
    },
    {
      k: KEY,
      ai: {
        enabled: true,
        defaultProvider: "p1",
        providers: [
          {
            id: "p1",
            name: "Fake",
            kind: "openai-compatible",
            baseUrl: `${HOST}/v1`,
            model: "fake-model",
          },
        ],
        ...ai,
      },
    },
  );
  await page.goto("/");
  await page.waitForFunction(
    () =>
      "__postapadTest" in globalThis &&
      "__postapadAi" in globalThis &&
      "__postapadEditor" in window,
  );
  await page.evaluate(() =>
    (
      window as unknown as { __postapadAi: { setKey(id: string, k: string): Promise<void> } }
    ).__postapadAi.setKey("p1", "sk-test"),
  );
  await page.getByTestId("new-note").click();
  await expect(page.locator(".editor-host .cm-content")).toHaveAttribute("contenteditable", "true");
}

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
});

test("the button suggests titles; Use applies one as a single undo step", async ({
  page,
  context,
}) => {
  await setup(page, context);
  await typeNote(page, LONG);
  const before = await value(page);
  await palette(page, "Suggest a title");
  const bar = page.getByTestId("ai-title-bar");
  await expect(bar).toBeVisible();
  await expect(bar.getByTestId("ai-title-text")).toHaveText("Hiring plan");
  expect(seen.requests).toBe(1);
  expect(seen.last).toContain("Yesterday we talked");
  expect(await value(page)).toBe(before); // nothing is written yet
  await bar.getByTestId("ai-title-use").click();
  await expect.poll(() => value(page)).toMatch(/^# Hiring plan\r?\n\r?\nYesterday/);
  await expect(bar).toHaveCount(0);
  await expect(page.getByTestId("note-row").first()).toContainText("Hiring plan");
  await page.locator(".editor-host .cm-content").click();
  await page.keyboard.press("Control+z");
  await expect.poll(() => value(page)).toBe(before); // one undo step
});

test("another idea or an edited text can be used, and Dismiss changes nothing", async ({
  page,
  context,
}) => {
  await setup(page, context);
  await typeNote(page, LONG);
  const before = await value(page);
  await palette(page, "Suggest a title");
  const bar = page.getByTestId("ai-title-bar");
  await bar.getByTestId("ai-title-more").click();
  await expect(bar.getByTestId("ai-title-idea")).toHaveCount(3);
  await bar.getByTestId("ai-title-idea").filter({ hasText: "Spring hires" }).click();
  await expect(bar.getByTestId("ai-title-input")).toHaveValue("Spring hires");
  await bar.getByTestId("ai-title-input").fill("My own title.");
  await bar.getByTestId("ai-title-use").click();
  await expect.poll(() => value(page)).toMatch(/^# My own title\r?\n/);

  // A second run on a note that now starts with a heading replaces that heading's text.
  await palette(page, "Suggest a title");
  await expect(page.getByTestId("ai-title-bar")).toBeVisible();
  await page.getByTestId("ai-title-bar").getByTestId("ai-title-dismiss").click();
  await expect(page.getByTestId("ai-title-bar")).toHaveCount(0);
  await expect.poll(() => value(page)).toMatch(/^# My own title\r?\n/);
  await palette(page, "Suggest a title");
  await page.getByTestId("ai-title-bar").getByTestId("ai-title-use").click();
  await expect.poll(() => value(page)).toMatch(/^# Hiring plan\r?\n\r?\nYesterday/);
  expect(before).toBe(LONG);
});

test("an edit after the request makes the suggestion go away instead of overwriting", async ({
  page,
  context,
}) => {
  await setup(page, context);
  await typeNote(page, LONG);
  await palette(page, "Suggest a title");
  await expect(page.getByTestId("ai-title-bar")).toBeVisible();
  await page.locator(".editor-host .cm-content").click();
  await page.keyboard.type(" And more.");
  await expect(page.getByTestId("ai-title-bar")).toHaveCount(0);
});

test("a note with a title property gets its title property changed", async ({ page, context }) => {
  await setup(page, context);
  await typeNote(page, LONG);
  await page.getByTestId("properties-toggle").click();
  const field = page.getByTestId("prop-title");
  await expect(field).toBeVisible();
  await field.fill("Old name");
  await field.press("Enter");
  await expect(page.getByTestId("note-row").first()).toContainText("Old name");
  await page.getByTestId("prop-title-ai").click();
  await page.getByTestId("ai-title-bar").getByTestId("ai-title-use").click();
  await expect(page.getByTestId("note-row").first()).toContainText("Hiring plan");
  await expect(field).toHaveValue("Hiring plan");
  expect(await value(page)).not.toContain("# ");
});

test("automatic mode is off by default: leaving an untitled note asks nothing", async ({
  page,
  context,
}) => {
  await setup(page, context);
  await typeNote(page, LONG);
  await page.getByTestId("new-note").click();
  await page.waitForTimeout(1500);
  expect(seen.requests).toBe(0);
  await expect(page.getByTestId("ai-title-bar")).toHaveCount(0);
});

test("automatic mode: one request after leaving, a quiet bar, no repeat after Dismiss", async ({
  page,
  context,
}) => {
  await setup(page, context, { autoTitle: true });
  await typeNote(page, LONG);
  await page.waitForTimeout(1500);
  expect(seen.requests).toBe(0); // typing and waiting never ask
  await page.getByTestId("new-note").click();
  await expect.poll(() => seen.requests).toBe(1);
  await page.getByTestId("note-row").filter({ hasText: "Yesterday" }).click();
  const bar = page.getByTestId("ai-title-bar");
  await expect(bar).toBeVisible();
  await expect(bar.getByTestId("ai-title-text")).toHaveText("Hiring plan");
  await expect(page.getByTestId("ai-title-bar")).toHaveCount(1);
  expect(await value(page)).toBe(LONG); // not written without Use
  await bar.getByTestId("ai-title-dismiss").click();
  await expect(bar).toHaveCount(0);
  await page.locator(".editor-host .cm-content").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" ok");
  await page.getByTestId("new-note").click();
  await page.waitForTimeout(1500);
  expect(seen.requests).toBe(1); // a small change does not ask again
});

test("automatic mode never asks while an IME composition is open", async ({ page, context }) => {
  await setup(page, context, { autoTitle: true });
  await typeNote(page, LONG);
  await page.locator(".editor-host .cm-content").evaluate((el) => {
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "ㅎ" }));
  });
  await page.waitForTimeout(1500);
  expect(seen.requests).toBe(0);
  await expect(page.getByTestId("ai-title-bar")).toHaveCount(0);
});
