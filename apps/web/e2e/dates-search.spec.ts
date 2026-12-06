// The due:, start: and has: search operators in the sidebar box.
import { ulid } from "@postapad/core";
import { expect, test } from "./fixtures";
import { seedNotes } from "./support/seed";

const pad = (n: number) => String(n).padStart(2, "0");
const day = (offset: number): string => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const note = (title: string, body: string, extra = "") =>
  `---\nid: ${ulid()}\ncreated: 2026-01-01T00:00:00Z\n${extra}postapad: 1\n---\n# ${title}\n\n${body}\n`;

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await seedNotes(page, [
    note("Late", "- [ ] pay 📅 2020-02-01"),
    note("Done", "- [x] paid 📅 2020-02-01 ✅ 2020-02-01"),
    note("Today", `- [ ] now 📅 ${day(0)}`),
    note("Soon", "text", `due: ${day(3)}\n`),
    note("Started", `- [ ] go 🛫 ${day(-1)}`),
    note("Plain", "nothing"),
  ]);
  await page.reload();
  await page.getByTestId("note-row").first().waitFor();
  await page.waitForFunction(() =>
    (globalThis as unknown as { __postapadTest: { indexed(): boolean } }).__postapadTest.indexed(),
  );
});

const titles = (page: import("@playwright/test").Page) => page.getByTestId("note-title");

test("due: words and has:", async ({ page }) => {
  const box = page.getByTestId("note-search");
  await box.fill("due:overdue");
  await expect(titles(page)).toHaveText(["Late"]);
  await box.fill("due:today");
  await expect(titles(page)).toHaveText(["Today"]);
  await box.fill("due:week");
  await expect(titles(page)).toHaveCount(2);
  await box.fill("has:due");
  await expect(titles(page)).toHaveCount(3);
  await box.fill("has:start");
  await expect(titles(page)).toHaveText(["Started"]);
  await box.fill("due:none");
  await expect(titles(page)).toHaveCount(3);
  await box.fill("due:<2021");
  await expect(titles(page)).toHaveText(["Late"]);
  await box.fill("start:overdue");
  await expect(titles(page)).toHaveCount(0);
});
