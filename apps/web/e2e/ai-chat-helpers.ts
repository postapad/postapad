// Shared by the AI chat specs: a fake OpenAI-compatible provider answered by a context route (no real network), seeding
// of the AI settings, and small helpers for the chat tab.
import type { BrowserContext, Page, Route } from "@playwright/test";
import { expect } from "./fixtures";

export const KEY = "postapad:settings";
export const SECRET = "sk-chat-secret-987654";
export const HOST = "https://llm.example.test";
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
};

export interface Fake {
  /** Text chunks of the next answer (or a function of the request body). */
  answer: string[] | ((body: string) => string[]);
  reasoning: string;
  finish: "stop" | "length";
  /** Keep the request open (a running answer); `release` finishes it. */
  hold: boolean;
  /** Raw SSE events for the request, instead of `answer` (tool calls). */
  script: ((body: string) => unknown[] | null) | null;
  seen: { auth: string | undefined; body: string }[];
  held: Route[];
}

const sse = (events: unknown[]): string =>
  events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";

export function answerBody(fake: Fake, body: string): string {
  const chunks = typeof fake.answer === "function" ? fake.answer(body) : fake.answer;
  const events: unknown[] = [];
  if (fake.reasoning !== "")
    events.push({ choices: [{ index: 0, delta: { reasoning_content: fake.reasoning } }] });
  for (const c of chunks) events.push({ choices: [{ index: 0, delta: { content: c } }] });
  events.push({ choices: [{ index: 0, delta: {}, finish_reason: fake.finish }] });
  return sse(events);
}

export async function fakeProvider(context: BrowserContext): Promise<Fake> {
  const fake: Fake = {
    answer: ["Hello ", "world"],
    reasoning: "",
    finish: "stop",
    hold: false,
    script: null,
    seen: [],
    held: [],
  };
  await context.route(`${HOST}/**`, async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    if (req.method() === "GET") {
      return route.fulfill({
        status: 200,
        headers: { ...CORS, "content-type": "application/json" },
        body: JSON.stringify({ data: [{ id: "fake-model" }, { id: "other-model" }] }),
      });
    }
    const body = req.postData() ?? "";
    fake.seen.push({ auth: req.headers().authorization, body });
    if (fake.hold) {
      fake.held.push(route);
      return;
    }
    return route.fulfill({
      status: 200,
      headers: { ...CORS, "content-type": "text/event-stream" },
      body: (() => {
        const events = fake.script?.(body) ?? null;
        return events ? sse(events) : answerBody(fake, body);
      })(),
    });
  });
  return fake;
}

export const provider = {
  id: "p1",
  name: "Fake",
  kind: "openai-compatible",
  baseUrl: `${HOST}/v1`,
  model: "fake-model",
};

export async function seedAi(
  page: Page,
  ai: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
): Promise<void> {
  await page.addInitScript(
    ({ k, ai: a, ex }: { k: string; ai: unknown; ex: Record<string, unknown> }) => {
      (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      const cur = JSON.parse(localStorage.getItem(k) ?? "{}") as Record<string, unknown>;
      localStorage.setItem(k, JSON.stringify({ ...cur, ...ex, ai: a }));
    },
    {
      k: KEY,
      ai: { enabled: true, providers: [provider], defaultProvider: "p1", ...ai },
      ex: extra,
    },
  );
}

export interface ChatHook {
  setKey(id: string, key: string): Promise<void>;
  chatState(): {
    ready: boolean;
    open: {
      chat: { id: string };
      messages: { role: string; text: string; state: string }[];
    } | null;
    list: unknown[];
    trashed: unknown[];
  } | null;
  chatDump(): Promise<string>;
  chatDbName(): string;
}

export async function bootChat(page: Page): Promise<void> {
  await page.goto("/");
  await page.waitForFunction(
    () =>
      "__postapadTest" in globalThis &&
      "__postapadAi" in globalThis &&
      "__postapadEditor" in window,
  );
  await page.evaluate(
    (s) => (globalThis as unknown as { __postapadAi: ChatHook }).__postapadAi.setKey("p1", s),
    SECRET,
  );
}

export async function openChatTab(page: Page): Promise<void> {
  await page.keyboard.press("Control+Shift+L");
  await expect(page.getByTestId("ai-panel")).toBeVisible();
  await page.getByTestId("ai-tab-chat").click();
  await expect(page.getByTestId("chat-input")).toBeVisible();
}

export async function sendChat(page: Page, text: string): Promise<void> {
  await page.getByTestId("chat-input").fill(text);
  await page.keyboard.press("Enter");
}

export const aiMessages = (page: Page) =>
  page.locator('[data-testid="chat-msg"][data-role="assistant"]');
export const userMessages = (page: Page) =>
  page.locator('[data-testid="chat-msg"][data-role="user"]');
export const dump = (page: Page) =>
  page.evaluate(() =>
    (globalThis as unknown as { __postapadAi: ChatHook }).__postapadAi.chatDump(),
  );

/** Answers every request the fake is holding with the normal answer. */
export async function releaseHeld(fake: Fake): Promise<void> {
  const routes = fake.held.splice(0);
  for (const r of routes) {
    await r.fulfill({
      status: 200,
      headers: { ...CORS, "content-type": "text/event-stream" },
      body: answerBody(fake, r.request().postData() ?? ""),
    });
  }
}
