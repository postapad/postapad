// AI settings (model parameters), Chromium only. The provider is a fake Ollama server on an HTTPS host answered by a
// context route: no real network. Parameters are set per model, stored only on Save, and a job against that model
// sends them in Ollama's `options`.
import type { BrowserContext, CDPSession, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { openSettingsCategory } from "./support/settings";

const KEY = "postapad:settings";
const HOST = "https://ollama.example.test";
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
};

interface Fake {
  chats: Record<string, unknown>[];
}

/** A fake Ollama: model list, model details and a streamed chat answer. */
async function fakeOllama(context: BrowserContext): Promise<Fake> {
  const fake: Fake = { chats: [] };
  await context.route(`${HOST}/**`, async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    const path = new URL(req.url()).pathname;
    const json = (body: unknown) =>
      route.fulfill({
        status: 200,
        headers: { ...CORS, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    if (path === "/api/tags")
      return json({
        models: [
          { name: "qwen-test:latest", details: { context_length: 32768 } },
          { name: "small:1b", details: {} },
        ],
      });
    if (path === "/api/ps") return json({ models: [] }); // asked before a second request to a model
    if (path === "/api/show")
      return json({
        parameters: "temperature 0.7\ntop_k 20",
        model_info: { "general.architecture": "qwen", "qwen.context_length": 32768 },
        capabilities: ["completion", "tools", "thinking"],
        thinking: { values: [false, "low", "high"], default: "high" },
      });
    if (path === "/api/chat") {
      fake.chats.push(JSON.parse(req.postData() ?? "{}") as Record<string, unknown>);
      const line = (o: unknown) => `${JSON.stringify(o)}\n`;
      return route.fulfill({
        status: 200,
        headers: { ...CORS, "content-type": "application/x-ndjson" },
        body:
          line({
            model: "qwen-test:latest",
            message: { role: "assistant", content: "Hi there" },
            done: false,
          }) +
          line({
            model: "qwen-test:latest",
            message: { role: "assistant", content: "" },
            done: true,
            done_reason: "stop",
            prompt_eval_count: 3,
            eval_count: 2,
          }),
      });
    }
    return route.fulfill({ status: 404, headers: CORS, body: "{}" });
  });
  return fake;
}

const provider = {
  id: "spark",
  name: "Spark",
  kind: "ollama",
  baseUrl: HOST,
  model: "qwen-test:latest",
};
const aiOn = { enabled: true, providers: [provider], defaultProvider: "spark" };

async function seed(page: Page, ai: unknown): Promise<void> {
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

async function boot(page: Page): Promise<void> {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadAi" in globalThis);
}

const stored = (page: Page) =>
  page.evaluate(
    (k) =>
      (JSON.parse(localStorage.getItem(k) ?? "{}") as { ai?: { profiles?: unknown } }).ai?.profiles,
    KEY,
  );

async function openFromPalette(page: Page): Promise<void> {
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("AI settings");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("ai-params")).toBeVisible();
}

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
});

test("set temperature and context length for a model; a job sends them", async ({
  page,
  context,
}) => {
  const fake = await fakeOllama(context);
  await seed(page, aiOn);
  await boot(page);

  await page.getByTestId("menu-ai").click();
  await page.getByRole("menuitem", { name: /AI settings/ }).click();
  const dialog = page.getByTestId("ai-params");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("ai-params-provider-spark")).toHaveAttribute(
    "aria-current",
    "true",
  );
  await expect(dialog.getByTestId("ai-params-model-small:1b")).toBeVisible(); // from /api/tags

  await dialog.getByTestId("ai-params-model-qwen-test:latest").click();
  await expect(dialog.getByTestId("ai-params-info")).toContainText("32,768");
  // The model's own default shows as the placeholder.
  await expect(dialog.getByTestId("ai-param-temperature")).toHaveAttribute("placeholder", "0.7");

  await dialog.getByTestId("ai-param-temperature").fill("3");
  await expect(dialog.getByTestId("ai-param-temperature-error")).toBeVisible();
  await dialog.getByTestId("ai-params-save").click();
  await expect(dialog.getByTestId("ai-params-save-error")).toBeVisible();
  expect(await stored(page)).toEqual([]);

  await dialog.getByTestId("ai-param-temperature").fill("0.3");
  await dialog.getByTestId("ai-param-contextLength").fill("8192");
  await expect(
    dialog.getByTestId("ai-params-model-qwen-test:latest").getByTestId("ai-params-own"),
  ).toBeVisible();
  await dialog.getByTestId("ai-params-save").click();
  await expect(dialog).toBeHidden();
  expect(await stored(page)).toEqual([
    {
      provider: "spark",
      model: "qwen-test:latest",
      params: { temperature: 0.3, contextLength: 8192 },
    },
  ]);

  await page.keyboard.press("Control+Shift+Y");
  await page.getByTestId("ai-prompt").fill("Say hi");
  await page.getByTestId("ai-run").click();
  const card = page.getByTestId("ai-job").first();
  await expect(card.getByTestId("ai-job-text")).toHaveText("Hi there");
  expect(fake.chats).toHaveLength(1);
  const body = fake.chats[0]!;
  expect(body.model).toBe("qwen-test:latest");
  expect(body.options).toMatchObject({ temperature: 0.3, num_ctx: 8192 });
  // No answer limit unless the user sets one: thinking models are never cut off by a hidden cap.
  expect(body.options).not.toHaveProperty("num_predict");
  // "What was sent" shows the parameters.
  const sent = card.getByTestId("ai-job-sent");
  await sent.locator("summary").click();
  await expect(sent.getByTestId("ai-job-sent-body")).toContainText('"contextLength": 8192');
});

test("all-models values, reset, and asking before unsaved changes are dropped", async ({
  page,
  context,
}) => {
  await fakeOllama(context);
  await seed(page, {
    ...aiOn,
    profiles: [{ provider: "spark", model: null, params: { keepAlive: "30m" } }],
  });
  await boot(page);
  await openFromPalette(page);
  const dialog = page.getByTestId("ai-params");
  await dialog.getByTestId("ai-params-model-small:1b").click();
  await dialog.getByTestId("ai-params-advanced").click();
  await expect(dialog.getByTestId("ai-param-keepAlive")).toHaveAttribute(
    "placeholder",
    "30m (all models)",
  );

  await dialog.getByTestId("ai-param-seed").fill("42");
  await dialog.getByTestId("ai-param-seed-reset").click();
  await expect(dialog.getByTestId("ai-param-seed")).toHaveValue("");
  await dialog.getByTestId("ai-param-seed").fill("7");

  await page.keyboard.press("Escape");
  await expect(dialog.getByTestId("ai-params-confirm")).toBeVisible();
  await dialog.getByTestId("ai-params-keep").click();
  await expect(dialog.getByTestId("ai-param-seed")).toHaveValue("7");
  await dialog.getByTestId("ai-params-cancel").click();
  await expect(dialog.getByTestId("ai-params-confirm")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(await stored(page)).toEqual([
    { provider: "spark", model: null, params: { keepAlive: "30m" } },
  ]);

  // Typing a model id that is not listed, then resetting the all-models values.
  await openFromPalette(page);
  await dialog.getByTestId("ai-params-new-model").fill("custom:7b");
  await dialog.getByTestId("ai-params-add").click();
  await expect(dialog.getByTestId("ai-params-current")).toHaveText("custom:7b");
  await dialog.getByTestId("ai-param-topK").fill("15");
  await dialog.getByTestId("ai-params-model-all").click();
  await dialog.getByTestId("ai-params-reset-model").click();
  await dialog.getByTestId("ai-params-save").click();
  await expect(dialog).toBeHidden();
  expect(await stored(page)).toEqual([
    { provider: "spark", model: "custom:7b", params: { topK: 15 } },
  ]);
});

test("narrow window: providers, models and parameters are steps with Back", async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fakeOllama(context);
  await seed(page, aiOn);
  await boot(page);
  await openFromPalette(page);
  const dialog = page.getByTestId("ai-params");
  const noOverflow = () =>
    dialog.evaluate(
      (el) => el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= 390,
    );

  await expect(dialog.getByTestId("ai-params-provider-spark")).toBeVisible();
  await expect(dialog.getByTestId("ai-params-models")).toBeHidden();
  expect(await noOverflow()).toBe(true);
  await dialog.getByTestId("ai-params-provider-spark").click();
  await expect(dialog.getByTestId("ai-params-models")).toBeVisible();
  await expect(dialog.getByTestId("ai-params-provider-spark")).toBeHidden();
  await dialog.getByTestId("ai-params-model-qwen-test:latest").click();
  await expect(dialog.getByTestId("ai-param-temperature")).toBeVisible();
  await expect(dialog.getByTestId("ai-params-models")).toBeHidden();
  expect(await noOverflow()).toBe(true);
  // The parameter pane scrolls on its own and ends above the actions, so nothing sits under the footer.
  const pane = await dialog.locator(".ai-params-fields").boundingBox();
  const footer = await dialog.getByTestId("ai-params-save").boundingBox();
  expect(pane && footer && pane.y + pane.height <= footer.y).toBe(true);
  await dialog.getByTestId("ai-params-back-models").click();
  await expect(dialog.getByTestId("ai-params-models")).toBeVisible();
  await dialog.getByTestId("ai-params-back-providers").click();
  await expect(dialog.getByTestId("ai-params-provider-spark")).toBeVisible();
});

test("a value being composed with an IME is not taken until the composition ends", async ({
  page,
  context,
}) => {
  await fakeOllama(context);
  await seed(page, aiOn);
  await boot(page);
  await openFromPalette(page);
  const dialog = page.getByTestId("ai-params");
  await dialog.getByTestId("ai-params-model-qwen-test:latest").click();
  const field = dialog.getByTestId("ai-param-temperature");
  await field.click();
  const cdp: CDPSession = await context.newCDPSession(page);
  for (const step of ["ㅇ", "이"])
    await cdp.send("Input.imeSetComposition", {
      text: step,
      selectionStart: step.length,
      selectionEnd: step.length,
    });
  // Mid-composition: nothing taken, so no error and no "own values" marker.
  await expect(dialog.getByTestId("ai-param-temperature-error")).toHaveCount(0);
  await expect(
    dialog.getByTestId("ai-params-model-qwen-test:latest").getByTestId("ai-params-own"),
  ).toHaveCount(0);
  await cdp.send("Input.insertText", { text: "이" });
  // Committed: the text is taken (and is not a number).
  await expect(dialog.getByTestId("ai-param-temperature-error")).toBeVisible();
  await field.fill("0.5");
  await expect(dialog.getByTestId("ai-param-temperature-error")).toHaveCount(0);
});

test("Settings > AI > Open shows the AI settings window and Esc returns to Settings", async ({
  page,
  context,
}) => {
  await fakeOllama(context);
  await seed(page, { ...aiOn, providers: [provider, { ...provider, id: "other", name: "Other" }] });
  await boot(page);
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await openSettingsCategory(page, "ai");
  await page.getByTestId("settings-ai-open").click();
  const dialog = page.getByTestId("ai-params");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("ai-params-provider-other")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("settings-ai")).toBeVisible();
});

test("Settings > AI only points to the AI settings window; providers are managed there", async ({
  page,
  context,
}) => {
  await fakeOllama(context);
  await seed(page, aiOn);
  await boot(page);
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await openSettingsCategory(page, "ai");
  const section = page.getByTestId("settings-ai");
  await expect(section).toBeVisible();
  await expect(section.getByTestId("settings-ai-enabled")).toBeChecked();
  await expect(section.getByTestId("ai-provider-spark")).toHaveCount(0);
  await expect(section.getByTestId("ai-add-provider")).toHaveCount(0);
  await expect(section.getByTestId("settings-ai-providers")).toContainText(
    "AI providers and models are set up in the AI settings window",
  );

  await section.getByTestId("settings-ai-open").click();
  const dialog = page.getByTestId("ai-params");
  await expect(dialog).toBeVisible();
  await dialog.getByTestId("ai-params-provider-spark").click();
  await dialog.getByTestId("ai-params-manage").locator("summary").click();

  // Rename, then remove the provider; the window falls back to the add form.
  await dialog.getByTestId("ai-spark-edit").click();
  await dialog.getByTestId("ai-spark-edit-name").fill("Lab box");
  await dialog.getByTestId("ai-spark-edit-save").click();
  await expect(dialog.getByTestId("ai-params-provider-spark")).toContainText("Lab box");
  await dialog.getByTestId("ai-spark-remove").click();
  await expect(dialog.getByTestId("ai-params-none")).toBeVisible();
  await expect(dialog.getByTestId("ai-add-provider")).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        (k) => (JSON.parse(localStorage.getItem(k) ?? "{}").ai?.providers ?? []).length,
        KEY,
      ),
    )
    .toBe(0);
});

test("a model's own instructions are saved, sent after the task, and reset", async ({
  page,
  context,
}) => {
  const fake = await fakeOllama(context);
  await seed(page, aiOn);
  await boot(page);
  await openFromPalette(page);
  const dialog = page.getByTestId("ai-params");
  await dialog.getByTestId("ai-params-model-qwen-test:latest").click();

  const section = dialog.getByTestId("ai-harness");
  await expect(section).toBeVisible();
  await expect(section.getByTestId("ai-harness-reset")).toBeDisabled();
  await section.getByTestId("ai-harness-instructions").fill("Always answer in rhyme.");
  await expect(section.getByTestId("ai-harness-reset")).toBeEnabled();
  await dialog.getByTestId("ai-params-save").click();
  await expect(dialog).toBeHidden();

  await page.keyboard.press("Control+Shift+Y");
  await page.getByTestId("ai-prompt").fill("Say hi");
  await page.getByTestId("ai-run").click();
  const card = page.getByTestId("ai-job").first();
  await expect(card.getByTestId("ai-job-text")).toHaveText("Hi there");
  const messages = fake.chats[0]!.messages as { role: string; content: string }[];
  const system = messages.find((m) => m.role === "system");
  expect(system?.content).toContain("Instructions for this model:\nAlways answer in rhyme.");
  const sent = card.getByTestId("ai-job-sent");
  await sent.locator("summary").click();
  await expect(sent.getByTestId("ai-sent-layers")).toBeVisible();

  // Reset puts the model back to the defaults; the next request carries no instructions.
  await openFromPalette(page);
  await dialog.getByTestId("ai-params-model-qwen-test:latest").click();
  await expect(dialog.getByTestId("ai-harness-instructions")).toHaveValue(
    "Always answer in rhyme.",
  );
  await dialog.getByTestId("ai-harness-reset").click();
  await expect(dialog.getByTestId("ai-harness-instructions")).toHaveValue("");
  await dialog.getByTestId("ai-params-save").click();
  await expect(dialog).toBeHidden();
  await page.keyboard.press("Control+Shift+Y");
  await page.getByTestId("ai-prompt").fill("Say hi again");
  await page.getByTestId("ai-run").click();
  await expect.poll(() => fake.chats.length).toBe(2);
  const second = (fake.chats[1]!.messages as { role: string; content: string }[]).find(
    (m) => m.role === "system",
  );
  expect(second?.content ?? "").not.toContain("Always answer in rhyme.");
});
