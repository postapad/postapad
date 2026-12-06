import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { noteText, test } from "./support/desktop";

// A vault that already holds far more notes than one connection may have requests in flight (256): the
// cross-note views must still list every item, with no read lost to a "busy" answer.
const COUNT = 600;
const idOf = (i: number): string => `01JFD${String(i).padStart(21, "0")}`;

test.use({
  seedVault: {
    fill: (dir: string) => {
      for (let i = 0; i < COUNT; i++) {
        writeFileSync(
          join(dir, `Note ${String(i)}.md`),
          noteText(idOf(i), `# Note ${String(i)}\n- [ ] item ${String(i)} [중요]\n`),
        );
      }
    },
  },
});

test("opening a vault with 600 notes: the Checkboxes and Labels views show every item", async ({
  desktop: d,
}) => {
  test.setTimeout(180_000);
  await expect(d.page.getByTestId("note-row").first()).toBeVisible({ timeout: 60_000 });
  await d.page.getByTestId("menu-notes").click();
  await d.page.getByRole("menuitem", { name: "Show checkboxes from all notes" }).click();
  await expect(d.page.getByTestId("check-row")).toHaveCount(COUNT, { timeout: 90_000 });
  await expect(d.page.getByTestId("views-unreadable")).toHaveCount(0);

  await d.page.getByTestId("views-tab-labels").click();
  await expect(d.page.getByTestId("label-row")).toHaveCount(COUNT, { timeout: 90_000 });
  await expect(d.page.getByTestId("views-unreadable")).toHaveCount(0);
});
