// Inline AI suggestions (Chromium only). The provider is a fake HTTPS host answered by a context route: no real
// network. A finished job's text edit is drawn over the note without changing it; Alt+Enter or the button accepts it
// as one undo step, Esc or the button rejects it, an accept over changed text is refused, and while an IME
// composition runs (simulated events) nothing is redrawn or applied.
import type { BrowserContext, Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";

const KEY = "postapad:settings";
const HOST = "https://llm.example.test";
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
};

interface AiHook {
  setKey(id: string, key: string): Promise<void>;
  startSuggestionJob(o: {
    prompt: string;
    kind: "replace" | "json";
    find?: string;
  }): Promise<string | null>;
  jobState(id: string): { state: string; decision: string | null; hasSuggestion: boolean } | null;
}
interface EditorHook {
  getValue(): string;
  setValue(text: string): void;
  setSelection(from: number, to?: number): void;
}

/** The fake provider answers every request with `answer.text`. */
async function fakeProvider(context: BrowserContext, answer: { text: string }): Promise<void> {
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

const provider = {
  id: "p1",
  name: "Fake",
  kind: "openai-compatible",
  baseUrl: `${HOST}/v1`,
  model: "fake-model",
};

const content = (page: Page) => page.locator(".editor-host .cm-content");
const bar = (page: Page) => page.getByTestId("ai-inline-bar");
const value = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.getValue(),
  );
const setValue = (page: Page, text: string) =>
  page.evaluate(
    (t) => (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.setValue(t),
    text,
  );
const caretAtEnd = (page: Page) =>
  page.evaluate(() => {
    const ed = (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor;
    ed.setSelection(ed.getValue().length);
  });
const fire = (page: Page, type: "compositionstart" | "compositionend") =>
  page.evaluate(
    (t) =>
      document
        .querySelector(".editor-host .cm-content")!
        .dispatchEvent(new CompositionEvent(t, { bubbles: true, data: "" })),
    type,
  );

/** Starts a job whose answer replaces `find` in the open note; resolves once it finished. */
async function suggest(page: Page, find: string): Promise<string> {
  const id = await page.evaluate(
    (f) =>
      (window as unknown as { __postapadAi: AiHook }).__postapadAi.startSuggestionJob({
        prompt: "Rewrite",
        kind: "replace",
        find: f,
      }),
    find,
  );
  expect(id).not.toBeNull();
  await expect
    .poll(() =>
      page.evaluate(
        (j) => (window as unknown as { __postapadAi: AiHook }).__postapadAi.jobState(j)?.state,
        id!,
      ),
    )
    .toBe("done");
  return id!;
}

const decision = (page: Page, id: string) =>
  page.evaluate(
    (j) => (window as unknown as { __postapadAi: AiHook }).__postapadAi.jobState(j)?.decision,
    id,
  );

let answer: { text: string };

test.beforeEach(async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
  answer = { text: "Postapad" };
  await fakeProvider(context, answer);
  await stampsOff(page);
  await page.addInitScript(
    ({ k, ai }: { k: string; ai: unknown }) => {
      (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      const cur = JSON.parse(localStorage.getItem(k) ?? "{}") as Record<string, unknown>;
      localStorage.setItem(k, JSON.stringify({ ...cur, ai }));
    },
    { k: KEY, ai: { enabled: true, providers: [provider], defaultProvider: "p1" } },
  );
  await page.goto("/");
  await page.waitForFunction(
    () =>
      "__postapadTest" in globalThis &&
      "__postapadAi" in globalThis &&
      "__postapadEditor" in window,
  );
  await page.evaluate(() =>
    (window as unknown as { __postapadAi: AiHook }).__postapadAi.setKey("p1", "sk-test"),
  );
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await setValue(page, "Hello world\r\n둘째 줄\r\n");
});

test("a suggestion is drawn without changing the note; Alt+Enter accepts it as one undo step", async ({
  page,
}) => {
  const id = await suggest(page, "world");
  await expect(bar(page)).toBeVisible();
  await expect(page.locator(".cm-ai-ins")).toHaveText("Postapad");
  await expect(page.locator(".cm-ai-del")).toHaveText("world");
  expect(await value(page)).toBe("Hello world\r\n둘째 줄\r\n");

  await content(page).click();
  await page.keyboard.press("Alt+Enter");
  await expect.poll(() => value(page)).toBe("Hello Postapad\r\n둘째 줄\r\n");
  await expect(bar(page)).toHaveCount(0);
  expect(await decision(page, id)).toBe("accepted");

  await page.keyboard.press("Control+Z");
  await expect.poll(() => value(page)).toBe("Hello world\r\n둘째 줄\r\n");
  await expect(bar(page)).toHaveCount(0); // an accepted suggestion does not come back
});

test("the Accept button applies; Esc and the Reject button leave the note unchanged", async ({
  page,
}) => {
  await suggest(page, "world");
  await page.getByTestId("ai-inline-accept").click();
  await expect.poll(() => value(page)).toBe("Hello Postapad\r\n둘째 줄\r\n");

  answer.text = "X";
  const rejected = await suggest(page, "둘째");
  await expect(bar(page)).toBeVisible();
  await content(page).click();
  await page.keyboard.press("Escape");
  await expect(bar(page)).toHaveCount(0);
  expect(await decision(page, rejected)).toBe("rejected");

  await suggest(page, "Hello");
  await page.getByTestId("ai-inline-reject").click();
  await expect(bar(page)).toHaveCount(0);
  expect(await value(page)).toBe("Hello Postapad\r\n둘째 줄\r\n");
});

test("an accept over changed text is refused; undoing back to the base makes it valid again", async ({
  page,
}) => {
  const id = await suggest(page, "world");
  await content(page).click();
  await caretAtEnd(page);
  await page.keyboard.type("!");
  await expect(bar(page)).toHaveAttribute("data-stale", "true");
  await page.keyboard.press("Alt+Enter");
  // The panel card's Accept is refused too.
  await page.keyboard.press("Control+Shift+L");
  await page.getByTestId("ai-sugg-accept").click();
  await expect(page.getByText("The note changed since this suggestion was made")).toBeVisible();
  expect(await value(page)).toBe("Hello world\r\n둘째 줄\r\n!");
  expect(await decision(page, id)).toBeNull();

  await content(page).click();
  await page.keyboard.press("Control+Z");
  await expect.poll(() => value(page)).toBe("Hello world\r\n둘째 줄\r\n");
  await expect(bar(page)).toHaveAttribute("data-stale", "false");
  await page.getByTestId("ai-inline-accept").click();
  await expect.poll(() => value(page)).toBe("Hello Postapad\r\n둘째 줄\r\n");
});

test("during an IME composition nothing is redrawn or applied (simulated events)", async ({
  page,
}) => {
  await content(page).click();
  await caretAtEnd(page);
  await fire(page, "compositionstart");
  await suggest(page, "world");
  await expect(bar(page)).toHaveCount(0); // a suggestion that arrives mid-composition waits
  await fire(page, "compositionend");
  await expect(bar(page)).toBeVisible();

  await fire(page, "compositionstart");
  await page.keyboard.press("Alt+Enter"); // a composition never triggers the accept
  await expect(bar(page)).toBeVisible();
  expect(await value(page)).toBe("Hello world\r\n둘째 줄\r\n");
  await fire(page, "compositionend");
  await page.keyboard.press("Alt+Enter");
  await expect.poll(() => value(page)).toBe("Hello Postapad\r\n둘째 줄\r\n");
});
