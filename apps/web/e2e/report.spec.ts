import { expect, test } from "./fixtures";

test("Help > Report a bug opens the issue form with the Environment prefilled", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await page.getByTestId("menu-help").click();
  await expect(page.locator('[data-menu="help"]')).toContainText("Request a feature");

  // Stop the new tab from hitting the network: answer its request locally.
  await context.route("https://github.com/**", (r) => r.fulfill({ status: 200, body: "ok" }));
  const popup = context.waitForEvent("page");
  await page.locator('[data-menu="help"]').getByText("Report a bug").click();
  const url = new URL((await popup).url());
  expect(url.pathname).toBe("/postapad/postapad/issues/new");
  expect(url.searchParams.get("template")).toBe("bug_report.yml");
  const env = JSON.parse(url.searchParams.get("environment")!) as Record<string, string>;
  expect(env.runtime).toBe("web");
  expect(env.language).toBe("en");
  expect(Object.keys(env).sort()).toEqual(
    ["app", "language", "os", "runtime", "screen", "uiStyle"].sort(),
  );
});
