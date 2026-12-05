import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";
import type { SweepTestHook } from "../src/storage/sweep-test-hook";

type Hooks = { __postapadSweepTest: SweepTestHook; __postapadTest: { ids(): string[] } };

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(
    () => "__postapadSweepTest" in globalThis && "__postapadTest" in globalThis,
  );
});

const files = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as Hooks).__postapadSweepTest.files());

test("the sweep removes an old orphan attachment file and keeps referenced and young ones", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "OPFS writable support differs per engine");
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(1);

  const noteId = await page.evaluate(
    () => (globalThis as unknown as Hooks).__postapadTest.ids()[0]!,
  );
  await page.evaluate(async (id) => {
    const h = (globalThis as unknown as Hooks).__postapadSweepTest;
    await h.attach(id, "kept.bin", [7, 8, 9]);
    await h.trash(id); // trashed notes keep their attachments
  }, noteId);
  expect(await files(page)).toHaveLength(1);

  const orphan = await page.evaluate(
    (id) => (globalThis as unknown as Hooks).__postapadSweepTest.plantOrphan(id, [1, 2, 3, 4]),
    noteId,
  );
  expect(await files(page)).toContain(orphan);
  expect(await files(page)).toHaveLength(2);

  // Default grace period: the orphan was just written, so it is kept.
  const young = await page.evaluate(() =>
    (globalThis as unknown as Hooks).__postapadSweepTest.sweep(undefined),
  );
  expect(young.removed).toBe(0);
  expect(await files(page)).toHaveLength(2);

  // No grace period stands in for "the orphan is old": it goes, the referenced file stays.
  const old = await page.evaluate(() =>
    (globalThis as unknown as Hooks).__postapadSweepTest.sweep(0),
  );
  expect(old).toMatchObject({ removed: 1, removedBytes: 4 });
  const left = await files(page);
  expect(left).toHaveLength(1);
  expect(left).not.toContain(orphan);
  const bytes = await page.evaluate(
    (id) => (globalThis as unknown as Hooks).__postapadSweepTest.readAttachment(id, "kept.bin"),
    noteId,
  );
  expect(bytes).toEqual([7, 8, 9]);
});
