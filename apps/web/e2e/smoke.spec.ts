import { expect, test } from "@playwright/test";

test("page loads and shows the hello text with no console errors", async ({ page }) => {
  const problems: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(m.text());
  });
  page.on("pageerror", (e) => problems.push(String(e)));

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Hello Postapad" })).toBeVisible();
  expect(problems).toEqual([]);
});
