// Where the AI panel lives (Chromium only): under the editor, in a resizable right column (its width survives a
// reload; a phone-width window shows it under the editor), or in a window of its own. The panel window only shows
// the main window's jobs: accepting a suggestion there applies it to the note in the main window as one undo step.
// Closing that window docks the panel again; reloading the main window makes the panel window wait and reconnect.
// The provider is a fake HTTPS host answered by a context route: no real network.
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
  startAiJob(o: {
    prompt: string;
    context: { noteId: null; text: string };
  }): Promise<string | null>;
  startSuggestionJob(o: { prompt: string; kind: "replace"; find: string }): Promise<string | null>;
  jobState(id: string): { state: string; decision: string | null } | null;
}
interface EditorHook {
  getValue(): string;
  setValue(text: string): void;
}

async function fakeProvider(
  context: BrowserContext,
  text: string,
  finish: "stop" | "length" = "stop",
): Promise<{ prompts: string[] }> {
  const seen = { prompts: [] as string[] };
  await context.route(`${HOST}/**`, async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    // A job first asks the server for the model's context size (GET); that is not a prompt.
    if (req.method() === "GET")
      return route.fulfill({
        status: 200,
        headers: { ...CORS, "content-type": "application/json" },
        body: JSON.stringify({ data: [{ id: "fake-model" }] }),
      });
    seen.prompts.push(req.postData() ?? "");
    const chunk = { choices: [{ index: 0, delta: { content: text }, finish_reason: null }] };
    const end = { choices: [{ index: 0, delta: {}, finish_reason: finish }] };
    return route.fulfill({
      status: 200,
      headers: { ...CORS, "content-type": "text/event-stream" },
      body: `data: ${JSON.stringify(chunk)}

data: ${JSON.stringify(end)}

data: [DONE]

`,
    });
  });
  return seen;
}

const provider = {
  id: "p1",
  name: "Fake",
  kind: "openai-compatible",
  baseUrl: `${HOST}/v1`,
  model: "fake-model",
};

async function seed(page: Page, extra: Record<string, unknown> = {}): Promise<void> {
  await page.addInitScript(
    ({ k, ai, extra: x }: { k: string; ai: unknown; extra: Record<string, unknown> }) => {
      (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      const cur = JSON.parse(localStorage.getItem(k) ?? "{}") as Record<string, unknown>;
      localStorage.setItem(k, JSON.stringify({ ...cur, ...x, ai }));
    },
    { k: KEY, ai: { enabled: true, providers: [provider], defaultProvider: "p1" }, extra },
  );
}

async function boot(page: Page): Promise<void> {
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
}

const panel = (p: Page) => p.getByTestId("ai-panel");
const sideWidth = (page: Page) =>
  page.getByTestId("right-dock").evaluate((el) => Math.round(el.getBoundingClientRect().width));
const value = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.getValue(),
  );
const content = (page: Page) => page.locator(".editor-host .cm-content");

async function moveTo(p: Page, to: "bottom" | "right" | "window"): Promise<void> {
  await p.getByTestId("ai-move").click();
  await expect(p.getByTestId("ai-move-menu")).toBeVisible();
  await p.getByTestId(`ai-move-${to}`).click();
}

async function detach(page: Page): Promise<Page> {
  const popup = page.waitForEvent("popup");
  await moveTo(page, "window");
  const w = await popup;
  await expect(w.getByTestId("ai-window")).toHaveAttribute("data-state", "live");
  await expect(panel(page)).toHaveCount(0); // the main window draws no panel while the window shows it
  return w;
}

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
});

test("moves under the editor, to the right column and back; the column width survives a reload", async ({
  page,
}) => {
  await seed(page);
  await boot(page);
  await page.keyboard.press("Control+Shift+L");
  await expect(panel(page)).toHaveAttribute("data-place", "bottom");
  await expect(page.getByTestId("editor-pane").getByTestId("ai-panel")).toBeVisible();

  await moveTo(page, "right");
  await expect(panel(page)).toHaveAttribute("data-place", "right");
  await expect(page.getByTestId("editor-pane").getByTestId("ai-panel")).toHaveCount(0);
  expect(await sideWidth(page)).toBe(380);
  // Keyboard: the splitter is on the column's left edge, so ArrowLeft widens it.
  await page.getByTestId("ai-splitter").focus();
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowLeft");
  await expect.poll(() => sideWidth(page)).toBe(428);
  // Pointer: drag the splitter 40 px to the right (narrower).
  // The splitter moves while the dock settles (the column's width, then the scrollbars); wait until it stands still.
  await page.getByTestId("ai-splitter").evaluate(
    (el) =>
      new Promise<void>((done) => {
        let last = -1;
        let still = 0;
        const tick = (): void => {
          const x = el.getBoundingClientRect().x;
          still = x === last ? still + 1 : 0;
          last = x;
          if (still >= 10) done();
          else requestAnimationFrame(tick);
        };
        tick();
      }),
  );
  const box = (await page.getByTestId("ai-splitter").boundingBox())!;
  await page.mouse.move(box.x + 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 42, box.y + box.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => sideWidth(page)).toBe(388);
  // The editor is not covered: the column sits beside it.
  const editor = (await page.getByTestId("editor-pane").boundingBox())!;
  const side = (await page.getByTestId("ai-side").boundingBox())!;
  expect(editor.x + editor.width).toBeLessThanOrEqual(side.x + 1);

  await page.reload();
  await page.waitForFunction(() => "__postapadAi" in globalThis);
  await page.keyboard.press("Control+Shift+L");
  await expect(panel(page)).toHaveAttribute("data-place", "right");
  expect(await sideWidth(page)).toBe(388);

  // Back under the editor from the AI menu.
  await page.getByTestId("menu-ai").click();
  await page.getByRole("menuitemcheckbox", { name: "AI panel under the editor" }).click();
  await expect(panel(page)).toHaveAttribute("data-place", "bottom");
  await expect(page.getByTestId("ai-side")).toHaveCount(0);
});

test("the right column goes away while only the sidebar shows and comes back with the editor", async ({
  page,
}) => {
  await seed(page, { aiPanelPosition: "right", aiPanelDock: "right" });
  await boot(page);
  await page.keyboard.press("Control+Shift+L");
  await expect(panel(page)).toHaveAttribute("data-place", "right");
  await expect(page.getByTestId("right-dock").getByTestId("ai-panel")).toBeVisible();

  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(1);
  const popup = page.waitForEvent("popup");
  await page.getByTestId("note-row").first().locator(".note-open").dblclick();
  const w = await popup;
  await expect(w.getByTestId("note-window")).toHaveAttribute("data-state", "ready");
  await expect(page.locator(".shell")).toHaveAttribute("data-detached", "true");
  await expect(panel(page)).toBeHidden();

  await w.close();
  await page.getByTestId("note-row").first().locator(".note-open").click();
  await expect(page.locator(".shell")).not.toHaveAttribute("data-detached", "true");
  await expect(panel(page)).toBeVisible();
});

test("a narrow window shows the right column under the editor", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seed(page, { aiPanelPosition: "right", aiPanelDock: "right" });
  await boot(page);
  await page.keyboard.press("Control+Shift+L");
  await expect(panel(page)).toHaveAttribute("data-place", "bottom");
  await expect(page.getByTestId("ai-side")).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(panel(page)).toHaveAttribute("data-place", "right");
});

test("in its own window: accept lands in the main note as one undo step; closing docks it again", async ({
  page,
  context,
}) => {
  await fakeProvider(context, "Postapad");
  await stampsOff(page);
  await seed(page);
  await boot(page);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await page.evaluate(() =>
    (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.setValue(
      "Hello world\r\n둘째 줄\r\n",
    ),
  );
  await page.keyboard.press("Control+Shift+L");
  await moveTo(page, "right");
  const w = await detach(page);
  // The window's title bar is a drag region like the note window's.
  const region = await w
    .getByTestId("win-bar")
    .evaluate(
      (el) =>
        getComputedStyle(el).getPropertyValue("-webkit-app-region") ||
        getComputedStyle(el).getPropertyValue("app-region"),
    );
  expect(region).toBe("drag");

  const id = await page.evaluate(() =>
    (window as unknown as { __postapadAi: AiHook }).__postapadAi.startSuggestionJob({
      prompt: "Rewrite",
      kind: "replace",
      find: "world",
    }),
  );
  expect(id).not.toBeNull();
  const card = w.getByTestId("ai-job");
  await expect(card).toHaveAttribute("data-state", "done");
  await expect(card.getByTestId("ai-suggestion")).toBeVisible();
  // The reply was read into a suggestion: only the suggestion shows; the raw reply is folded away.
  await expect(card.getByTestId("ai-job-text")).toHaveCount(0);
  await expect(card.getByTestId("ai-job-raw-text")).toBeHidden();
  await card.getByTestId("ai-job-raw").locator("summary").click();
  await expect(card.getByTestId("ai-job-raw-text")).toHaveText("Postapad");
  await card.getByTestId("ai-sugg-accept").click();
  await expect.poll(() => value(page)).toBe("Hello Postapad\r\n둘째 줄\r\n");
  await expect(card.getByTestId("ai-sugg-decision")).toHaveAttribute("data-decision", "accepted");

  await content(page).click();
  await page.keyboard.press("Control+Z");
  await expect.poll(() => value(page)).toBe("Hello world\r\n둘째 줄\r\n");

  // Reloading the main window: the panel window waits, then reconnects (the jobs lived in the old page).
  await page.reload();
  await expect(w.getByTestId("ai-window")).toHaveAttribute("data-state", "live");
  await page.waitForFunction(() => "__postapadAi" in globalThis);
  await expect(panel(page)).toHaveCount(0);
  await expect(w.getByTestId("ai-empty")).toBeVisible();

  // "Attach back" closes the window; the panel docks where it was (the right column).
  const closed = w.waitForEvent("close");
  await w.getByTestId("ai-attach").click();
  await closed;
  await expect(panel(page)).toHaveAttribute("data-place", "right");
});

test("hiding the panel closes its window; it stays hidden until shown again", async ({ page }) => {
  await seed(page);
  await boot(page);
  await page.keyboard.press("Control+Shift+L");
  const w = await detach(page);
  const closed = w.waitForEvent("close");
  await page.keyboard.press("Control+Shift+L");
  await closed;
  await expect(panel(page)).toHaveCount(0);
  await page.keyboard.press("Control+Shift+L");
  await expect(panel(page)).toHaveAttribute("data-place", "bottom");
});

test("in its own window: the notice buttons (Open AI settings, Continue) act in the main window", async ({
  page,
  context,
}) => {
  const fake = await fakeProvider(context, "A cut-off ans", "length");
  await stampsOff(page);
  await seed(page);
  await boot(page);
  await page.keyboard.press("Control+Shift+L");
  const w = await detach(page);
  const id = await page.evaluate(() =>
    (window as unknown as { __postapadAi: AiHook }).__postapadAi.startAiJob({
      prompt: "Tell me a long story",
      context: { noteId: null, text: "" },
    }),
  );
  expect(id).not.toBeNull();
  const card = w.getByTestId("ai-job");
  await expect(card).toHaveAttribute("data-state", "done");
  await expect(card.getByTestId("ai-job-notice-length-cut")).toBeVisible();

  // "Run again with a higher limit" opens the model settings in the main window, not in this one.
  await card.getByTestId("ai-job-raise-limit").click();
  await expect(page.getByTestId("ai-params")).toBeVisible();
  await expect(w.getByTestId("ai-params")).not.toBeVisible();
  await page.getByTestId("ai-params-cancel").click();
  await expect(page.getByTestId("ai-params")).not.toBeVisible();

  // "Continue" asks again with the answer so far, and the new job shows in the window.
  expect(fake.prompts).toHaveLength(1);
  await card.getByTestId("ai-job-continue").click();
  await expect(w.getByTestId("ai-job")).toHaveCount(2);
  await expect.poll(() => fake.prompts.length).toBe(2);
  expect(fake.prompts[1]).toContain("A cut-off ans");
  expect(fake.prompts[1]).toContain("Continue exactly where your previous answer stopped");
});

test("the panel window knows the user's skills by name, and follows edits made in the main window", async ({
  page,
}) => {
  await seed(page);
  await boot(page);
  await page.keyboard.press("Control+Shift+L");
  const w = await detach(page);
  const nameOf = (id: string) =>
    w.evaluate(
      (i) =>
        (
          globalThis as unknown as { __postapadPanelSkillName(id: string): string | null }
        ).__postapadPanelSkillName(i),
      id,
    );
  expect(await nameOf("my-skill")).toBeNull();
  // A skill saved in the main window reaches the panel window (a read-only copy).
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("AI skills");
  await page.keyboard.press("Enter");
  const dialog = page.getByTestId("skills-dialog");
  await dialog.getByTestId("skill-new").click();
  await dialog.getByTestId("skill-name").fill("Tidy headings");
  await dialog.getByTestId("skill-prompt").fill("Make heading levels consistent.");
  await dialog.getByTestId("skill-save").click();
  await expect(dialog.getByTestId("skill-item-tidy-headings")).toContainText("Yours");
  await expect.poll(() => nameOf("tidy-headings")).toBe("Tidy headings");
});
