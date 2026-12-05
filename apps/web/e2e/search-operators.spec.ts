// Search operators in the sidebar box: label:, topic:, is:pinned, negation, quoting, and the help list.
import { ulid } from "@postapad/core";
import { expect, test } from "./fixtures";
import { seedNotes } from "./support/seed";

const note = (title: string, body: string, extra = "") =>
  `---\nid: ${ulid()}\ncreated: 2026-01-01T00:00:00Z\n${extra}postapad: 1\n---\n# ${title}\n\n${body}\n`;

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await seedNotes(page, [
    note("Alpha", "[중요] word", "topics: [home]\n"),
    note("Beta", "[urgent] word", "topics: [work]\npinned: true\n"),
    note("Gamma", "word only"),
  ]);
  await page.reload();
  await page.getByTestId("note-row").first().waitFor();
  await page.waitForFunction(() =>
    (globalThis as unknown as { __postapadTest: { indexed(): boolean } }).__postapadTest.indexed(),
  );
});

const titles = (page: import("@playwright/test").Page) => page.getByTestId("note-title");

test("label, topic, pinned and negation narrow the list", async ({ page }) => {
  const box = page.getByTestId("note-search");
  await box.fill("label:중요");
  await expect(titles(page)).toHaveText(["Alpha"]);
  await box.fill("topic:WORK word");
  await expect(titles(page)).toHaveText(["Beta"]);
  await box.fill("is:pinned");
  await expect(titles(page)).toHaveText(["Beta"]);
  await box.fill("word -topic:home");
  await expect(titles(page)).toHaveCount(2);
  await box.fill("after:2000-01-01 before:2000-01-02");
  await expect(titles(page)).toHaveCount(0);
  await box.fill("unknown:thing");
  await expect(titles(page)).toHaveCount(0);
});

test("the help lists the operators", async ({ page }) => {
  await page.getByTestId("search-help-toggle").click();
  await expect(page.getByTestId("search-help")).toContainText("has:attachment");
  await expect(page.getByTestId("search-help")).toContainText("label:");
});
