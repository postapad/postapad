// The calendar and Due views (overlay): month grid, agenda, overdue section, opening a note from an item, hiding
// done items, and the app-bar button and menu entry.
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
    note(
      "Chores",
      `- [ ] water plants 📅 ${day(0)}\n- [ ] pay rent 📅 2020-01-05\n- [x] old job 📅 2020-01-06 ✅ 2020-01-06`,
    ),
    note("Trip", "packing", `due: ${day(0)}\n`),
    note("Later", `- [ ] far away 📅 2099-06-01`),
  ]);
  await page.reload();
  await page.getByTestId("note-row").first().waitFor();
});

test("the app-bar button opens the calendar with today's items and the overdue ones", async ({
  page,
}) => {
  await page.getByTestId("calendar-toggle").click();
  await expect(page.getByTestId("calendar-view")).toBeVisible();
  const today = page.locator(`[data-testid=cal-day][data-day="${day(0)}"]`);
  await expect(today).toHaveAttribute("data-today", "true");
  await expect(today.getByTestId("cal-item")).toHaveCount(2);
  await expect(page.getByTestId("cal-overdue").getByTestId("cal-entry")).toHaveCount(1);
  await expect(page.getByTestId("cal-overdue")).toContainText("pay rent");
  // The day list shows the picked day (today by default).
  await expect(page.getByTestId("cal-day-list").getByTestId("cal-entry")).toHaveCount(2);
});

test("clicking an item opens its note and closes the overlay", async ({ page }) => {
  await page.getByTestId("calendar-toggle").click();
  await page
    .locator(`[data-testid=cal-day][data-day="${day(0)}"]`)
    .getByTestId("cal-item")
    .filter({ hasText: "water plants" })
    .click();
  await expect(page.getByTestId("views-pane")).toHaveCount(0);
  await expect(page.locator(".editor-host .cm-content")).toContainText("water plants");
});

test("ticking a task in the day list writes the note; hide done removes done items", async ({
  page,
}) => {
  await page.getByTestId("calendar-toggle").click();
  await page
    .getByTestId("cal-day-list")
    .getByTestId("cal-entry")
    .filter({ hasText: "water plants" })
    .getByTestId("cal-toggle")
    .click(); // not check(): the box is redrawn from the scanned note, which can reset it before the write lands
  await expect(
    page.getByTestId("cal-day-list").getByTestId("cal-entry").filter({ hasText: "water plants" }),
  ).toHaveAttribute("data-done", "true");
  await page.getByTestId("views-hide-resolved").check();
  await expect(
    page.getByTestId("cal-day-list").getByTestId("cal-entry").filter({ hasText: "water plants" }),
  ).toHaveCount(0);
});

test("the month can be changed and the Due view lists overdue, today and upcoming", async ({
  page,
}) => {
  await page.getByTestId("calendar-toggle").click();
  const month = await page.getByTestId("cal-month").textContent();
  await page.getByTestId("cal-next").click();
  await expect(page.getByTestId("cal-month")).not.toHaveText(month ?? "");
  await page.getByTestId("cal-today").click();
  await expect(page.getByTestId("cal-month")).toHaveText(month ?? "");

  await page.getByTestId("open-due").click();
  await expect(page.getByTestId("due-view")).toBeVisible();
  await expect(page.getByTestId("due-overdue")).toContainText("pay rent");
  await expect(page.getByTestId("due-today")).toContainText("water plants");
  await expect(page.getByTestId("due-today")).toContainText("Trip");
  await expect(page.getByTestId("due-upcoming")).toContainText("far away");
  await expect(page.getByTestId("due-earlier")).toContainText("old job");
  await page.getByTestId("views-hide-resolved").check();
  await expect(page.getByTestId("due-earlier")).toHaveCount(0);
});

test("the View menu opens the calendar and the Due view", async ({ page }) => {
  await page.getByTestId("menu-view").click();
  await page.getByTestId("cmd-view.calendar").click();
  await expect(page.getByTestId("calendar-view")).toBeVisible();
  await page.getByTestId("menu-view").click();
  await page.getByTestId("cmd-view.due").click();
  await expect(page.getByTestId("due-view")).toBeVisible();
});
