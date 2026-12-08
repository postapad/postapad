// AI skills: a skill moved to the trash shows under "Removed skills" and comes back as a file; an id that is in use is
// never overwritten (both are kept). Chromium only; no AI request is made.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const SETTINGS = "postapad:settings";

async function withAi(page: Page): Promise<void> {
  await page.addInitScript(
    ({ k, ai }: { k: string; ai: unknown }) => {
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      const cur = JSON.parse(localStorage.getItem(k) ?? "{}") as Record<string, unknown>;
      localStorage.setItem(k, JSON.stringify({ ...cur, ai }));
    },
    {
      k: SETTINGS,
      ai: {
        enabled: true,
        providers: [
          {
            id: "p1",
            name: "Fake",
            kind: "openai-compatible",
            baseUrl: "https://llm.example.test",
          },
        ],
      },
    },
  );
}

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
});

test("a removed skill is restored, and an id in use keeps both", async ({ page }) => {
  await withAi(page);
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("AI skills");
  await page.keyboard.press("Enter");
  const dialog = page.getByTestId("skills-dialog");
  await expect(dialog).toBeVisible();

  const make = async (title: string, prompt = "Do it."): Promise<void> => {
    await dialog.getByTestId("skill-new").click();
    await dialog.getByTestId("skill-name").fill(title);
    await dialog.getByTestId("skill-prompt").fill(prompt);
    await dialog.getByTestId("skill-save").click();
    await expect(dialog.getByTestId("skill-item-tidy")).toContainText(title);
  };

  await make("Tidy");
  await dialog.getByTestId("skill-reset").click(); // "Move to trash"
  await expect(dialog.getByTestId("skill-item-tidy")).toHaveCount(0);

  await dialog.getByTestId("skills-removed-open").click();
  await expect(dialog.getByTestId("skills-removed-item")).toHaveCount(1);
  await dialog.getByTestId("skill-restore-tidy").click();
  await expect(dialog.getByTestId("skill-item-tidy")).toContainText("Tidy");

  // Remove it again, make a new skill with the same id, then restore the old one: both stay.
  await dialog.getByTestId("skill-reset").click();
  await make("Tidy", "Other.");
  await dialog.getByTestId("skills-removed-open").click();
  await expect(dialog.getByTestId("skills-removed-item")).not.toHaveCount(0);
  await dialog.getByTestId("skill-restore-tidy").first().click();
  await expect(dialog.getByTestId("skill-item-tidy")).toBeVisible();
  await expect(dialog.getByTestId("skill-item-tidy-restored")).toBeVisible();
});
