// AI web search through the user's own search server (Chromium only). The provider and the search server are fake HTTPS
// hosts answered by context routes: no real network. Covers: off = no web tool and no search request; on = nothing is
// searched before the user allows the query, the edited query is what leaves, and the answer shows its sources.
import { expect, stampsOff, test } from "./fixtures";
import {
  bootChat,
  fakeProvider,
  openChatTab,
  seedAi,
  sendChat,
  type Fake,
} from "./ai-chat-helpers";

const SEARCH = "https://search.example.test";
let fake: Fake;
let searches: string[];

const toolCall = (args: Record<string, unknown>): unknown[] => [
  {
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index: 0,
              id: "w1",
              type: "function",
              function: { name: "web_search", arguments: JSON.stringify(args) },
            },
          ],
        },
      },
    ],
  },
  { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
];
const text = (s: string): unknown[] => [
  { choices: [{ index: 0, delta: { content: s } }] },
  { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
];

test.beforeEach(async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
  fake = await fakeProvider(context);
  searches = [];
  await context.route(`${SEARCH}/**`, async (route) => {
    const req = route.request();
    const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    searches.push(req.url());
    return route.fulfill({
      status: 200,
      headers: { ...cors, "content-type": "application/json" },
      body: JSON.stringify({
        results: [
          { url: "https://news.example.org/a", title: "News item", content: "It happened." },
        ],
      }),
    });
  });
  await stampsOff(page);
});

const web = {
  enabled: true,
  mode: "endpoint",
  endpoint: SEARCH,
  askBeforeSearch: true,
  maxSearches: 2,
};

test("web search off: the toggle is hidden, no web tool is sent and nothing is searched", async ({
  page,
}) => {
  await seedAi(page);
  await bootChat(page);
  await openChatTab(page);
  await expect(page.getByTestId("chat-web")).toHaveCount(0);
  await sendChat(page, "hello");
  await expect(page.getByTestId("chat-msg-text").last()).toContainText("Hello world");
  expect(fake.seen.every((s) => !s.body.includes("web_search"))).toBe(true);
  expect(searches).toEqual([]);
});

test("web search on: asks before the query leaves, sends the edited words, shows the source chip", async ({
  page,
}) => {
  await seedAi(page, { web });
  fake.script = (body) => {
    const calls = (body.match(/"role":"tool"/g) ?? []).length;
    return calls === 0 ? toolCall({ query: "my private idea" }) : text("It happened [web:1].");
  };
  await bootChat(page);
  await openChatTab(page);
  await expect(page.getByTestId("chat-web")).toBeEnabled();
  await page.getByTestId("chat-web").check();
  await sendChat(page, "what happened?");
  await expect(page.getByTestId("ai-web-ask")).toBeVisible();
  expect(searches).toEqual([]); // nothing before Allow
  await page.getByTestId("ai-web-query").fill("edited words");
  await page.getByTestId("ai-web-allow").click();
  await expect(page.getByTestId("chat-web-chip")).toContainText("news.example.org");
  expect(searches).toEqual([`${SEARCH}/search?q=edited%20words&format=json`]);
  expect(fake.seen[0]!.body).toContain("web_search");
  // The toggle is chosen again for every message.
  await expect(page.getByTestId("chat-web")).not.toBeChecked();
});

test("Stop refuses the search: no search request is made", async ({ page }) => {
  await seedAi(page, { web });
  fake.script = (body) =>
    (body.match(/"role":"tool"/g) ?? []).length === 0
      ? toolCall({ query: "q" })
      : text("No web, then.");
  await bootChat(page);
  await openChatTab(page);
  await page.getByTestId("chat-web").check();
  await sendChat(page, "look it up");
  await page.getByTestId("ai-web-stop").click();
  await expect(page.getByTestId("chat-msg-text").last()).toContainText("No web, then.");
  expect(searches).toEqual([]);
});

async function askAi(page: import("@playwright/test").Page, prompt: string): Promise<void> {
  await page.keyboard.press("Control+Shift+L");
  await expect(page.getByTestId("ai-panel")).toBeVisible();
  await page.getByTestId("ai-ask").click();
  await page.getByTestId("ai-prompt").fill(prompt);
}

test("Ask AI job: off by default each time; with the box ticked it asks first and the card shows the source", async ({
  page,
}) => {
  await seedAi(page, { web });
  fake.script = (body) =>
    (body.match(/"role":"tool"/g) ?? []).length === 0
      ? toolCall({ query: "job words" })
      : text("Found it [web:1].");
  await bootChat(page);
  await askAi(page, "look this up");
  await expect(page.getByTestId("ai-ask-web")).not.toBeChecked();
  await page.getByTestId("ai-ask-web").check();
  await expect(page.getByTestId("ai-ask-web-note")).toBeVisible();
  await page.getByTestId("ai-run").click();
  await expect(page.getByTestId("ai-web-ask")).toBeVisible();
  expect(searches).toEqual([]); // nothing before Allow
  await page.getByTestId("ai-web-allow").click();
  const card = page.getByTestId("ai-job").first();
  await expect(card.getByTestId("ai-job-status")).toHaveAttribute("data-state", "done");
  await expect(card.getByTestId("chat-web-chip")).toContainText("news.example.org");
  expect(searches).toEqual([`${SEARCH}/search?q=job%20words&format=json`]);
  expect(fake.seen[0]!.body).toContain("web_search");
  // The next task starts with the box off again.
  await page.getByTestId("ai-ask").click();
  await expect(page.getByTestId("ai-ask-web")).not.toBeChecked();
});

test("Ask AI job without the box: no web tool is sent and nothing is searched", async ({
  page,
}) => {
  await seedAi(page, { web });
  await bootChat(page);
  await askAi(page, "no web please");
  await page.getByTestId("ai-run").click();
  const card = page.getByTestId("ai-job").first();
  await expect(card.getByTestId("ai-job-text")).toHaveText("Hello world");
  expect(fake.seen.every((s) => !s.body.includes("web_search"))).toBe(true);
  expect(searches).toEqual([]);
  await expect(card.getByTestId("chat-web-sources")).toHaveCount(0);
});
