import { expect, test } from "./fixtures";

test("page loads without a welcome heading", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("editor-pane")).toBeVisible();
  await expect(page.getByRole("heading", { name: /Welcome to Postapad|환영합니다/ })).toHaveCount(
    0,
  );
  await expect(page.getByTestId("stage-empty-new")).toBeVisible();
  await expect(page.getByTestId("stage-empty-import")).toBeVisible();
});

test("page carries the CSP meta tag", async ({ page }) => {
  await page.goto("/");
  const csp = await page
    .locator('meta[http-equiv="Content-Security-Policy"]')
    .first() // the build-time policy; a second one (frames off) is added at startup
    .getAttribute("content");
  expect(csp).toContain("default-src 'self'");
  expect(csp).not.toContain("unsafe-inline");
  // No eval. 'wasm-unsafe-eval' (own-origin WebAssembly only, see csp.ts) is a different keyword.
  expect(csp).not.toContain("'unsafe-eval'");
});

test("charset stays the first head element; CSP meta follows it", async ({ page }) => {
  await page.goto("/");
  const order = await page.evaluate(() =>
    Array.from(document.head.children)
      .slice(0, 2)
      .map((el) =>
        el.getAttribute("charset") !== null ? "charset" : el.getAttribute("http-equiv"),
      ),
  );
  expect(order).toEqual(["charset", "Content-Security-Policy"]);
});

test("fixture catches a CSP violation and blocks the external request", async ({
  page,
  allowProblems,
}) => {
  const problems = allowProblems();
  const external: string[] = [];
  // Abort anything off-origin so a regression can never reach the network.
  await page.route(
    (url) => url.hostname !== "localhost",
    (route) => {
      external.push(route.request().url());
      return route.abort();
    },
  );
  await page.goto("/");
  await page.evaluate(() => {
    const s = document.createElement("script");
    s.src = "https://example.invalid/evil.js";
    document.head.appendChild(s);
  });
  await expect.poll(() => problems.csp.length).toBeGreaterThan(0);
  expect(problems.csp[0]).toContain("script-src");
  expect(external).toEqual([]); // CSP blocked it before any request was made
  // The opt-out covers only the provoked violation: nothing else may slip through.
  expect(problems.pageErrors).toEqual([]);
  for (const m of problems.console) expect(m).toMatch(/Content Security Policy/i);
});
