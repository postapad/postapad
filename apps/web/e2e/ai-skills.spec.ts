// AI skills: the editor exists only while AI is set up, edits a built-in skill, resets it (the edited copy goes to the
// trash) and never turns a skill file into a note. Chromium only; no AI request is made.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const SETTINGS = "postapad:settings";
const SKILLS = "postapad:ai-skills";

type Hook = {
  __postapadTest: { vaultFile(name: string): Promise<{ text: string; rev: string } | null> };
};
const vaultSkill = (page: Page, id: string) =>
  page.evaluate(
    (n) => (globalThis as unknown as Hook).__postapadTest.vaultFile(n),
    `skills/${id}.md`,
  );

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

async function palette(page: Page, query: string) {
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill(query);
}

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
});

test("with AI off there is no skills command", async ({ page }) => {
  await page.goto("/");
  await palette(page, "AI skills");
  await expect(page.getByRole("option", { name: "AI skills" })).toHaveCount(0);
});

test("edit a skill, reset one field, reset the skill; the file is never a note", async ({
  page,
}) => {
  await withAi(page);
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  const rowsBefore = await page.getByTestId("note-row").count();
  const idsBefore = await page.evaluate(() =>
    (globalThis as unknown as { __postapadTest: { ids(): string[] } }).__postapadTest.ids(),
  );

  await palette(page, "AI skills");
  await page.keyboard.press("Enter");
  const dialog = page.getByTestId("skills-dialog");
  await expect(dialog).toBeVisible();
  for (const id of ["organize", "restyle", "find-links", "beamer-assist", "title"]) {
    await expect(dialog.getByTestId(`skill-item-${id}`)).toBeVisible();
  }

  await dialog.getByTestId("skill-item-restyle").click();
  const name = dialog.getByTestId("skill-name");
  const prompt = dialog.getByTestId("skill-prompt");
  const builtinName = await name.inputValue();
  const builtinPrompt = await prompt.inputValue();
  await expect(dialog.getByTestId("skill-reset-name")).toHaveCount(0);
  await expect(dialog.getByTestId("skill-save")).toBeDisabled();

  await name.fill("My restyle");
  await prompt.fill("Always use dashes for lists.");
  await dialog.getByTestId("skill-save").click();
  await expect(dialog.getByTestId("skill-item-restyle")).toContainText("My restyle");
  await expect(dialog.getByTestId("skill-item-restyle")).toContainText("Edited");
  expect((await vaultSkill(page, "restyle"))?.text).toContain("Always use dashes");

  // One field back to the built-in text; the other edit stays.
  await dialog.getByTestId("skill-reset-name").click();
  await expect(name).toHaveValue(builtinName);
  await expect(prompt).toHaveValue("Always use dashes for lists.");
  await dialog.getByTestId("skill-save").click();
  await expect(dialog.getByTestId("skill-item-restyle")).toContainText(builtinName);

  // Whole skill back to the built-in; the edited copy is kept in the trash list.
  await dialog.getByTestId("skill-reset").click();
  await expect(dialog.getByTestId("skill-item-restyle")).toContainText("Built-in");
  await expect(prompt).toHaveValue(builtinPrompt);
  // The file left the vault's skills folder (it is in the vault trash, not deleted).
  expect(await vaultSkill(page, "restyle")).toBeNull();
  expect(await page.evaluate((k) => localStorage.getItem(k), SKILLS)).toBeNull();

  // A user skill.
  await dialog.getByTestId("skill-new").click();
  await name.fill("Tidy headings");
  await prompt.fill("Make heading levels consistent.");
  await dialog.getByTestId("skill-save").click();
  await expect(dialog.getByTestId("skill-item-tidy-headings")).toContainText("Yours");

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // Skill files are not notes: not in the list, the ids or the search.
  await expect(page.getByTestId("note-row")).toHaveCount(rowsBefore);
  expect(
    await page.evaluate(() =>
      (globalThis as unknown as { __postapadTest: { ids(): string[] } }).__postapadTest.ids(),
    ),
  ).toEqual(idsBefore);
  await page.getByTestId("note-search").fill("dashes");
  await expect(page.getByTestId("note-row")).toHaveCount(0);
});

test("a saved skill is a file in the vault and is still there after a reload", async ({ page }) => {
  await withAi(page);
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await palette(page, "AI skills");
  await page.keyboard.press("Enter");
  const dialog = page.getByTestId("skills-dialog");
  await dialog.getByTestId("skill-new").click();
  await dialog.getByTestId("skill-name").fill("Tidy headings");
  await dialog.getByTestId("skill-prompt").fill("Make heading levels consistent.");
  await dialog.getByTestId("skill-save").click();
  await expect(dialog.getByTestId("skill-item-tidy-headings")).toContainText("Yours");
  const saved = await vaultSkill(page, "tidy-headings");
  expect(saved?.text).toContain("Make heading levels consistent.");
  expect(await page.evaluate((k) => localStorage.getItem(k), SKILLS)).toBeNull();

  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  expect((await vaultSkill(page, "tidy-headings"))?.text).toBe(saved?.text);
  await palette(page, "AI skills");
  await page.keyboard.press("Enter");
  await expect(
    page.getByTestId("skills-dialog").getByTestId("skill-item-tidy-headings"),
  ).toContainText("Yours");
});
