// A skill chain with a fake provider (Chromium only, no real network): "Polish and check" runs the draft stage, then the
// check stage, one after the other; only the final text becomes the one suggestion (an inline edit that Reject leaves
// alone). A check that finds problems stops the chain: the card shows the issues and nothing is suggested.
import type { BrowserContext, Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";

const KEY = "postapad:settings";
const HOST = "https://llm.example.test";
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
};
interface EditorHook {
  getValue(): string;
  setValue(text: string): void;
  setSelection(from: number, to?: number): void;
}
/** The answers the fake provider gives, one per request, and the user messages it received. */
const script = { answers: [] as string[], received: [] as string[] };

async function fakeProvider(context: BrowserContext): Promise<void> {
  await context.route(`${HOST}/**`, async (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers: CORS });
    // Only a chat request takes the next scripted answer (other calls to the host, such as a model list, do not).
    const chat =
      route.request().method() === "POST" && route.request().url().endsWith("/chat/completions");
    let content = "";
    if (chat) {
      const body = JSON.parse(route.request().postData() ?? "{}") as {
        messages?: { role: string; content: string }[];
      };
      script.received.push(body.messages?.filter((m) => m.role === "user").at(-1)?.content ?? "");
      content = script.answers.shift() ?? "";
    }
    const chunk = { choices: [{ index: 0, delta: { content } }] };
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

test.beforeEach(async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
  script.answers = [];
  script.received = [];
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
  await page.evaluate(() => {
    const ed = (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor;
    ed.setValue("teh quick brown fox");
    ed.setSelection(0, ed.getValue().length);
  });
});

async function run(page: Page): Promise<void> {
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("Polish and check");
  await page.keyboard.press("Enter");
}

test("draft then check: two stages in order, one suggestion, nothing changes until Accept", async ({
  page,
}) => {
  script.answers = ["The quick brown fox.", '{"ok": true, "issues": []}'];
  await run(page);
  await expect(page.getByTestId("ai-inline-bar")).toBeVisible();
  expect(await value(page)).toBe("teh quick brown fox");
  const stages = page.getByTestId("ai-stage");
  await expect(stages).toHaveCount(2);
  await expect(stages.nth(0)).toHaveAttribute("data-state", "done");
  await expect(stages.nth(1)).toHaveAttribute("data-state", "done");
  // The check was given the draft, not the original.
  expect(script.received).toHaveLength(2);
  expect(script.received[1]).toContain("The quick brown fox.");
  await page.getByTestId("ai-inline-accept").click();
  await expect.poll(() => value(page)).toBe("The quick brown fox.");
});

test("a check that finds problems sends the draft back once, then stops and suggests nothing", async ({
  page,
}) => {
  const bad = '{"ok": false, "issues": [{"quote": "jumps", "problem": "Added a fact."}]}';
  script.answers = ["The quick brown fox jumps.", bad, "The quick brown fox jumps again.", bad];
  await run(page);
  await expect(page.getByTestId("ai-chain-stopped")).toContainText("Added a fact.");
  await expect(page.getByTestId("ai-inline-bar")).toHaveCount(0);
  expect(await value(page)).toBe("teh quick brown fox");
  // draft, check, the draft again with the issues, the check again: no further loop.
  expect(script.received).toHaveLength(4);
  expect(script.received[2]).toContain("Added a fact.");
  await expect(page.getByTestId("ai-stage")).toHaveCount(4);
});
