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

/** Calls `__postapadSweepTest[method](...args)` in the page. */
const hook = <K extends keyof SweepTestHook>(
  page: Page,
  method: K,
  ...args: Parameters<SweepTestHook[K]>
): Promise<Awaited<ReturnType<SweepTestHook[K]>>> =>
  page.evaluate(
    ([m, a]) => {
      const h = (globalThis as unknown as Hooks).__postapadSweepTest as unknown as Record<
        string,
        (...x: unknown[]) => Promise<unknown>
      >;
      return h[m]!(...a);
    },
    [method, args] as [string, unknown[]],
  ) as Promise<Awaited<ReturnType<SweepTestHook[K]>>>;

async function newNote(page: Page, count: number): Promise<string> {
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(count);
  return page.evaluate(() => (globalThis as unknown as Hooks).__postapadTest.ids()[0]!);
}

test("the sweep quarantines an old orphan attachment file, keeps referenced and young ones, and deletes it a week later", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "OPFS writable support differs per engine");
  const noteId = await newNote(page, 1);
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
  const young = await hook(page, "sweep", undefined);
  expect(young).toMatchObject({ quarantined: 0, removed: 0 });
  expect(await files(page)).toHaveLength(2);

  // No grace period stands in for "the orphan is old": it goes to the quarantine, the referenced file stays.
  const old = await hook(page, "sweep", 0);
  expect(old).toMatchObject({ quarantined: 1, quarantinedBytes: 4, removed: 0 });
  const left = await files(page);
  expect(left).toHaveLength(1);
  expect(left).not.toContain(orphan);
  const held = await hook(page, "quarantined");
  expect(held).toHaveLength(1);
  const [heldNote, heldName] = held[0]!.split("/") as [string, string];
  expect(heldNote).toBe(noteId);
  expect(heldName).toMatch(/^\d+\./); // quarantine time first
  expect(heldName.slice(heldName.indexOf(".") + 1)).toBe(orphan.split("/")[1]);
  expect(await hook(page, "readAttachment", noteId, "kept.bin")).toEqual([7, 8, 9]);

  // Within the week it stays in the quarantine.
  expect(await hook(page, "sweep", 0)).toMatchObject({ removed: 0 });
  expect(await hook(page, "quarantined")).toHaveLength(1);

  // No quarantine period stands in for "a week later": now it is deleted.
  expect(await hook(page, "sweep", 0, 0)).toMatchObject({ removed: 1, removedBytes: 4 });
  expect(await hook(page, "quarantined")).toEqual([]);
  expect(await files(page)).toHaveLength(1);
  expect(await hook(page, "readAttachment", noteId, "kept.bin")).toEqual([7, 8, 9]);
});

test("files in the folder of a note the database does not have are never swept", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "OPFS writable support differs per engine");
  await newNote(page, 1);
  const stray = await hook(page, "plantOrphan", "01ARZ3NDEKTSV4RRFFQ69G5FAV", [5]);
  expect(await hook(page, "sweep", 0, 0)).toMatchObject({ quarantined: 0, removed: 0 });
  expect(await files(page)).toContain(stray);
  expect(await hook(page, "quarantined")).toEqual([]);
});

test("an attachment file found in the quarantine is put back on read and by the sweep", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "OPFS writable support differs per engine");
  const noteId = await newNote(page, 1);
  await hook(page, "attach", noteId, "one.bin", [1, 1]);
  await hook(page, "attach", noteId, "two.bin", [2, 2, 2]);
  const placed = await files(page);
  expect(placed).toHaveLength(2);
  // As if a sweep had judged them before their rows were committed.
  for (const path of placed) await hook(page, "quarantine", path);
  expect(await files(page)).toEqual([]);
  expect(await hook(page, "quarantined")).toHaveLength(2);

  // Reading one brings its file back.
  expect(await hook(page, "readAttachment", noteId, "one.bin")).toEqual([1, 1]);
  expect(await files(page)).toHaveLength(1);

  // The sweep brings back the other (its row refers to it), even with no quarantine period.
  expect(await hook(page, "sweep", 0, 0)).toMatchObject({ restored: 1, removed: 0 });
  expect((await files(page)).sort()).toEqual([...placed].sort());
  expect(await hook(page, "quarantined")).toEqual([]);
  expect(await hook(page, "readAttachment", noteId, "two.bin")).toEqual([2, 2, 2]);
});
