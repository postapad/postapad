// AI network opt-in: while AI is off the page can reach nothing but its own origin, and a startup policy makes
// the browser itself refuse every endpoint that was not configured when the page started. Chromium only.
// Remote hosts are stubbed at the context so the test stays offline; a blocked request never reaches the stub.
import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const KEY = "postapad:settings";
const PROVIDER = "https://llm.example.test";
const OTHER = "https://other.example.test";

const lockMeta = (page: Page) => page.locator('meta[data-postapad="connect-lock"]');

/** Every request of the context that is not to the app origin; remote hosts are answered by a stub. */
async function guardNetwork(page: Page, context: BrowserContext) {
  const external: string[] = [];
  const reached: string[] = [];
  context.on("request", (r) => {
    if (new URL(r.url()).hostname !== "localhost") external.push(r.url());
  });
  await context.route(
    (url) => url.hostname !== "localhost",
    (route) => {
      reached.push(route.request().url());
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "access-control-allow-origin": "*" },
        body: "{}",
      });
    },
  );
  void page;
  return { external, reached };
}

async function withAiProvider(page: Page): Promise<void> {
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
        providers: [{ id: "p1", name: "Test", kind: "openai-compatible", baseUrl: PROVIDER }],
      },
    },
  );
}

const tryFetch = (page: Page, url: string) =>
  page.evaluate(
    (u) =>
      fetch(u).then(
        (r) => `ok ${r.status}`,
        () => "blocked",
      ),
    url,
  );

// The git backup's API origin is admitted only while a git repository is connected (a startup flag).
const GIT_LOCK = "connect-src 'self'";

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
});

test("AI off: connect-src is locked to the own origin and a session makes no external request", async ({
  page,
  context,
  allowProblems,
}) => {
  const problems = allowProblems();
  const { external, reached } = await guardNetwork(page, context);
  const all: string[] = [];
  context.on("request", (r) => all.push(r.url()));
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await expect(lockMeta(page)).toHaveCount(1);
  await expect(lockMeta(page)).toHaveAttribute("content", GIT_LOCK);
  const before = await page.getByTestId("note-row").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  // Even a request the app code made by mistake would be refused by the browser.
  expect(await tryFetch(page, `${PROVIDER}/v1/models`)).toBe("blocked");
  await expect.poll(() => problems.csp.some((m) => m.startsWith("connect-src"))).toBe(true);
  expect(external).toEqual([]);
  expect(reached).toEqual([]);
  const origin = new URL(page.url()).origin;
  expect(all.length).toBeGreaterThan(0);
  expect(all.filter((u) => !u.startsWith(`${origin}/`) && !u.startsWith("data:"))).toEqual([]);
});

test("AI on with one provider: only that origin is admitted", async ({
  page,
  context,
  allowProblems,
}) => {
  const problems = allowProblems();
  const { reached } = await guardNetwork(page, context);
  await withAiProvider(page);
  await page.goto("/");
  await expect(lockMeta(page)).toHaveCount(1);
  await expect(lockMeta(page)).toHaveAttribute("content", `${GIT_LOCK} ${PROVIDER}`);
  expect(await tryFetch(page, `${PROVIDER}/v1/models`)).toBe("ok 200");
  expect(await tryFetch(page, `${OTHER}/v1/models`)).toBe("blocked");
  await expect.poll(() => problems.csp.filter((m) => m.startsWith("connect-src")).length).toBe(1);
  expect(reached).toEqual([`${PROVIDER}/v1/models`]);
});

test("git backup on: the GitHub API origin is admitted, and only it", async ({
  page,
  context,
  allowProblems,
}) => {
  allowProblems();
  const { reached } = await guardNetwork(page, context);
  await page.addInitScript(() => localStorage.setItem("postapad:git-backup", "1"));
  await page.goto("/");
  await expect(lockMeta(page)).toHaveAttribute(
    "content",
    "connect-src 'self' https://api.github.com",
  );
  expect(await tryFetch(page, `${OTHER}/v1/models`)).toBe("blocked");
  expect(reached).toEqual([]);
});

test("a provider added during the session is not admitted until the page reloads", async ({
  page,
  context,
  allowProblems,
}) => {
  const problems = allowProblems();
  const { reached } = await guardNetwork(page, context);
  await page.goto("/");
  await expect(lockMeta(page)).toHaveAttribute("content", GIT_LOCK);
  await page.evaluate(
    ({ k, ai }) => {
      const cur = JSON.parse(localStorage.getItem(k) ?? "{}") as Record<string, unknown>;
      localStorage.setItem(k, JSON.stringify({ ...cur, ai }));
    },
    {
      k: KEY,
      ai: {
        enabled: true,
        providers: [{ id: "p1", name: "Test", kind: "openai-compatible", baseUrl: PROVIDER }],
      },
    },
  );
  expect(await tryFetch(page, `${PROVIDER}/v1/models`)).toBe("blocked");
  await expect.poll(() => problems.csp.length).toBeGreaterThan(0);
  expect(reached).toEqual([]);
  await page.reload();
  await expect(lockMeta(page)).toHaveAttribute("content", `${GIT_LOCK} ${PROVIDER}`);
  expect(await tryFetch(page, `${PROVIDER}/v1/models`)).toBe("ok 200");
});
