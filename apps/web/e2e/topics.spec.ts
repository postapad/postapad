// Topic suggestions in the properties panel and the sidebar "Merge topics" action.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

interface Store {
  ids(): string[];
  text(id: string): Promise<string>;
  setText(id: string, text: string): Promise<void>;
}
const hook = <T>(page: Page, fn: (s: Store, ...a: string[]) => Promise<T> | T, ...args: string[]) =>
  page.evaluate(
    ([src, a]) =>
      new Function("s", "a", `return (${src})(s, ...a)`)(
        (globalThis as unknown as { __postapadTest: Store }).__postapadTest,
        a,
      ) as Promise<T>,
    [fn.toString(), args] as const,
  );
const stored = (page: Page, id: string) => hook(page, (s, i) => s.text(i!), id);

async function twoNotes(page: Page): Promise<[string, string]> {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await page.getByTestId("new-note").click();
  await expect.poll(async () => (await hook(page, (s) => s.ids())).length).toBe(1);
  const first = (await hook(page, (s) => s.ids()))[0]!;
  const text = await stored(page, first);
  await hook(
    page,
    (s, i, t) => s.setText(i!, t!),
    first,
    text.replace(/\n---\n/, "\ntopics:\n  - Design\n  - 프로젝트\n---\n"),
  );
  await page.getByTestId("new-note").click();
  await expect.poll(async () => (await hook(page, (s) => s.ids())).length).toBe(2);
  const second = (await hook(page, (s) => s.ids())).find((i) => i !== first)!;
  return [first, second];
}

test("typing a topic offers similar existing topics, and Create stays possible", async ({
  page,
}) => {
  const [, second] = await twoNotes(page);
  await page.getByTestId("properties-toggle").click();
  const field = page.getByTestId("prop-topics");
  await field.click();
  // Focus alone lists the topics in use.
  await expect(page.getByTestId("topic-suggest-option")).toHaveCount(2);
  await field.fill("desig");
  await expect(page.getByTestId("topic-suggest-option")).toHaveText([/Design/]);
  await expect(page.getByTestId("topic-suggest-create")).toContainText('Create "desig"');
  await field.press("ArrowDown");
  await field.press("Enter");
  await expect.poll(async () => await stored(page, second)).toContain("Design");
  // A Korean near-duplicate (plural suffix) finds the existing topic.
  await field.pressSequentially("프로젝트들");
  await expect(page.getByTestId("topic-suggest-option")).toContainText(["프로젝트"]);
  await page.getByTestId("topic-suggest-option").first().dispatchEvent("mousedown");
  await expect.poll(async () => await stored(page, second)).toContain("프로젝트");
  // A new name is created as typed.
  await field.pressSequentially("brand-new");
  await field.press("Enter");
  await expect.poll(async () => await stored(page, second)).toContain("brand-new");
});

test("Merge topics renames a topic across notes after listing them", async ({ page }) => {
  const [first, second] = await twoNotes(page);
  await hook(
    page,
    (s, i, t) => s.setText(i!, t!),
    second,
    (await stored(page, second)).replace(/\n---\n/, "\ntopics:\n  - 프로젝트\n---\n"),
  );
  await page.getByTestId("topic-chips-toggle").click();
  const chip = page.getByTestId("topic-chip").filter({ hasText: "프로젝트" });
  await chip.getByTestId("topic-merge").click();
  const dialog = page.getByTestId("topic-merge-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("topic-merge-affected-count")).toContainText("2");
  await dialog.getByTestId("topic-merge-into").fill("Design");
  await dialog.getByTestId("topic-merge-dialog-confirm").click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => await stored(page, first)).not.toContain("프로젝트");
  await expect.poll(async () => await stored(page, second)).toContain("Design");
  await expect.poll(async () => await stored(page, second)).not.toContain("프로젝트");
});
