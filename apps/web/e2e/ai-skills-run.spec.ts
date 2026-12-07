// Built-in AI skills run on the open note with a fake provider (Chromium only, no real network): Organize shows a
// card that changes the note only on Accept (a label is added), Restyle shows an inline edit on the selection that
// Reject leaves untouched.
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
const answer = { text: "" };

async function fakeProvider(context: BrowserContext): Promise<void> {
  await context.route(`${HOST}/**`, async (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers: CORS });
    const chunk = { choices: [{ index: 0, delta: { content: answer.text } }] };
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

test.beforeEach(async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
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
});

test("organize: the card changes nothing until Accept, which adds the label", async ({ page }) => {
  answer.text = '{"add":["plan"],"remove":[],"group":null,"reason":"fits"}';
  await page.evaluate(() =>
    (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.setValue(
      "Trip plan\r\n",
    ),
  );
  await palette(page, "Organize this note");
  const card = page.getByTestId("ai-suggestion");
  await expect(card).toBeVisible();
  await expect(card).toHaveAttribute("data-kind", "labels");
  expect(await value(page)).toBe("Trip plan\r\n");
  await page.getByTestId("ai-sugg-accept").click();
  await expect.poll(() => value(page)).toBe("Trip plan\r\n[plan]\r\n");
  await expect(page.getByTestId("ai-sugg-decision")).toHaveAttribute("data-decision", "accepted");
});

test("restyle: an inline edit on the selection; Reject leaves the note as it was", async ({
  page,
}) => {
  answer.text = "- one\n- two";
  await page.evaluate(() => {
    const ed = (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor;
    ed.setValue("* one\r\n* two");
    ed.setSelection(0, ed.getValue().length);
  });
  await palette(page, "Restyle the selection");
  await expect(page.getByTestId("ai-inline-bar")).toBeVisible();
  expect(await value(page)).toBe("* one\r\n* two");
  await page.getByTestId("ai-inline-reject").click();
  await expect(page.getByTestId("ai-inline-bar")).toHaveCount(0);
  expect(await value(page)).toBe("* one\r\n* two");
});
