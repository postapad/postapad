import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { readZip } from "@postapad/core";

type Hook = {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
  text(id: string): Promise<string>;
};
const hook = <T>(page: Page, fn: (h: Hook) => Promise<T> | T) =>
  page.evaluate(`(${fn.toString()})(globalThis.__postapadTest)`) as Promise<T>;

async function newNote(page: Page, body: string): Promise<string> {
  const before = await page.locator("[data-testid=note-row]").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  const ids = await hook(page, (h) => h.ids());
  const id = ids[ids.length - 1]!;
  await page.evaluate(
    ([i, b]) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.setBody(i!, b!),
    [id, body],
  );
  return id;
}
const storedText = (page: Page, id: string) =>
  page.evaluate(
    (i) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.text(i),
    id,
  );
async function menu(page: Page, item: RegExp) {
  await page.getByRole("menuitem", { name: "File" }).click();
  await page.getByRole("menuitem", { name: item }).click();
}

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
});

test("export note downloads the exact stored text named after the title", async ({ page }) => {
  const id = await newNote(page, "# 장보기 목록\r\n우유\r\n");
  const stored = await storedText(page, id);
  const [dl] = await Promise.all([page.waitForEvent("download"), menu(page, /Export note/)]);
  // WebKit's Linux backend reports spaces in suggested names as underscores.
  expect(dl.suggestedFilename().replace(/_/g, " ")).toBe("장보기 목록.md");
  const bytes = await readFile((await dl.path())!);
  expect(Buffer.from(bytes).equals(Buffer.from(stored, "utf8"))).toBe(true);
});

test("export all writes a zip with every note outside the trash", async ({ page }) => {
  const a = await newNote(page, "# Same\nfirst");
  const b = await newNote(page, "# Same\nsecond");
  await newNote(page, "# Trashed");
  const texts = { a: await storedText(page, a), b: await storedText(page, b) };
  await page
    .getByTestId("note-row")
    .filter({ hasText: "Trashed" })
    .getByRole("button", { name: "Move note to trash" })
    .click();
  await expect(page.getByTestId("note-row")).toHaveCount(2);
  const [dl] = await Promise.all([page.waitForEvent("download"), menu(page, /Export all/)]);
  expect(dl.suggestedFilename()).toMatch(/^postapad-export-\d{4}-\d{2}-\d{2}\.zip$/);
  const entries = readZip(new Uint8Array(await readFile((await dl.path())!)));
  const names = entries.map((e) => e.name).sort();
  expect(names).toHaveLength(3); // two notes + the label definitions
  expect(names).toContain(".postapad/labels.json");
  expect(names).toContain("Same.md");
  expect(names).toContain("Same (2).md");
  const dec = new TextDecoder();
  const bodies = entries.filter((e) => e.name.startsWith("Same")).map((e) => dec.decode(e.data));
  expect(bodies.sort()).toEqual([texts.a, texts.b].sort());
});

test("import via the file picker adopts a file and keeps Korean and CRLF", async ({ page }) => {
  const content = "# 가져온 노트\r\n본문\r\n";
  await page.getByTestId("import-input").setInputFiles({
    name: "from disk.md",
    mimeType: "text/markdown",
    buffer: Buffer.from(content, "utf8"),
  });
  await expect(page.getByTestId("note-title")).toHaveText(["가져온 노트"]);
  const ids = await hook(page, (h) => h.ids());
  const text = await storedText(page, ids[0]!);
  expect(text).toContain("source: from disk.md");
  expect(text.endsWith(content)).toBe(true);
  await expect(page.getByTestId("io-status")).toContainText("Imported 1 of 1");
});

test("importing invalid UTF-8 is refused with a message and nothing is stored", async ({
  page,
}) => {
  await page.getByTestId("import-input").setInputFiles({
    name: "bad.txt",
    mimeType: "text/plain",
    buffer: Buffer.from([0x61, 0xff, 0xfe]),
  });
  await expect(page.getByTestId("io-status")).toContainText("not valid UTF-8");
  await expect(page.getByTestId("note-row")).toHaveCount(0);
});

test("dropping files on the sidebar imports them; a known id asks before keeping both", async ({
  page,
}) => {
  const drop = async (name: string, content: string) => {
    const dt = await page.evaluateHandle(
      ([n, c]) => {
        const d = new DataTransfer();
        d.items.add(new File([c!], n!, { type: "text/markdown" }));
        return d;
      },
      [name, content],
    );
    await page.dispatchEvent("[data-testid=sidebar]", "dragover", { dataTransfer: dt });
    await page.dispatchEvent("[data-testid=sidebar]", "drop", { dataTransfer: dt });
  };
  await drop("dropped.txt", "dropped body");
  await expect(page.getByTestId("note-row")).toHaveCount(1);
  const ids = await hook(page, (h) => h.ids());
  const stored = await storedText(page, ids[0]!);
  expect(stored).toContain("source: dropped.txt");
  // Re-import the stored file: same id -> choice dialog.
  await drop("again.md", stored);
  await expect(page.getByTestId("import-conflict-dialog")).toBeVisible();
  await expect(page.getByTestId("note-row")).toHaveCount(1);
  await page.getByTestId("import-keep-both").click();
  await expect(page.getByTestId("note-row")).toHaveCount(2);
  expect(await storedText(page, ids[0]!)).toBe(stored); // original untouched
});
