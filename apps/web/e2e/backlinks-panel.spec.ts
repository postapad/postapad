import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";

type Hook = { setBody(id: string, body: string): Promise<void>; ids(): string[] };
const hook = <T>(page: Page, fn: (h: Hook, a: string[]) => Promise<T> | T, args: string[] = []) =>
  page.evaluate(
    ([src, a]) =>
      new Function("h", "a", `return (${src})(h, a)`)(
        (globalThis as unknown as { __postapadTest: Hook }).__postapadTest,
        a,
      ) as Promise<T>,
    [fn.toString(), args] as [string, string[]],
  );

async function newNote(page: Page, body: string): Promise<string> {
  const before = await page.locator("[data-testid=note-row]").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  const ids = await hook(page, (h) => h.ids());
  const id = ids[ids.length - 1]!;
  await hook(page, (h, a) => h.setBody(a[0]!, a[1]!), [id, body]);
  return id;
}

test("backlinks panel lists linking notes with a context line and opens them", async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  const a = await newNote(page, "# Alpha\n");
  const b = await newNote(page, `# Beta\nsee <b>[[${a}|alpha]]</b> here\n`);

  await page.getByRole("menuitem", { name: "View", exact: true }).click();
  await page.getByRole("menuitemcheckbox", { name: "Show backlinks" }).click();
  await expect(page.getByTestId("backlinks-panel")).toBeVisible();

  // Open Alpha: Beta links to it.
  await page.getByTestId("note-row").filter({ hasText: "Alpha" }).click();
  const item = page.getByTestId("backlink");
  await expect(item).toHaveCount(1);
  await expect(item).toContainText("Beta");
  // The context line is text: the markup shows literally.
  await expect(page.getByTestId("backlink-context")).toHaveText(`see <b>[[${a}|alpha]]</b> here`);

  // Live update: removing the link empties the list.
  await hook(page, (h, x) => h.setBody(x[0]!, "# Beta\nno link\n"), [b]);
  await expect(page.getByTestId("backlinks-empty")).toBeVisible();
  await hook(page, (h, x) => h.setBody(x[0]!, `# Beta\nagain [[${x[1]}]]\n`), [b, a]);
  await expect(item).toHaveCount(1);

  // Keyboard: focus the entry and press Enter to open the note.
  await item.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-testid=note-row] .note-open[aria-current=true]")).toContainText(
    "Beta",
  );
});

test("backlinks panel lists the open note's broken links and rewrites an ambiguous one on click", async ({
  page,
}) => {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await newNote(page, "# Twin\none\n");
  await newNote(page, "# Twin\ntwo\n");
  await newNote(page, "# Dee\nsee [[Twin]] and [[Nowhere]]\n");

  await page.getByRole("menuitem", { name: "View", exact: true }).click();
  await page.getByRole("menuitemcheckbox", { name: "Show backlinks" }).click();
  await page.getByTestId("note-row").filter({ hasText: "Dee" }).click();

  await expect(page.getByTestId("broken-link")).toHaveCount(2);
  await expect(page.getByTestId("broken-link").first()).toHaveAttribute("data-state", "ambiguous");
  await expect(page.getByTestId("broken-context").first()).toHaveText(
    "see [[Twin]] and [[Nowhere]]",
  );
  await expect(page.getByTestId("broken-candidate")).toHaveCount(2);

  // Nothing is rewritten until the click.
  await page.waitForFunction(() => "__postapadEditor" in globalThis);
  const body = () =>
    page.evaluate(() =>
      (
        globalThis as unknown as { __postapadEditor: { getValue(): string } }
      ).__postapadEditor.getValue(),
    );
  expect(await body()).toBe("# Dee\nsee [[Twin]] and [[Nowhere]]\n");

  await page.getByTestId("broken-candidate").nth(1).getByTestId("broken-choose").click();
  await expect.poll(body).toMatch(/^# Dee\nsee \[\[[0-9A-Z]{26}\|Twin\]\] and \[\[Nowhere\]\]\n$/);

  // One undo step restores the title link.
  await page.keyboard.press("Control+z");
  await expect.poll(body).toBe("# Dee\nsee [[Twin]] and [[Nowhere]]\n");
});
