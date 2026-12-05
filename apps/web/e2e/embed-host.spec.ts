import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// The embed box decides text or file chip from the stored name, size and type: a big binary is never read when the
// note opens, SVG and HTML are always chips, text above the limit is a chip, and "Insert text file" refuses it.

interface EditorHook {
  getValue(): string;
  setValue(text: string): void;
  setSelection(from: number, to?: number): void;
}
interface TestHook {
  ids(): string[];
  blobNames(id: string): Promise<string[]>;
  recordBlobReads(): Promise<void>;
  blobReads(): string[];
}
const editor = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.getValue(),
  );

function noise(n: number): Buffer {
  const b = Buffer.alloc(n);
  let x = 987654321;
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    b[i] = x >>> 24;
  }
  b[0] = 0xff;
  return b;
}

async function start(page: Page) {
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadEditor" in window);
  await page.getByTestId("new-note").click();
  await expect(page.locator(".editor-host .cm-content")).toHaveAttribute("contenteditable", "true");
  await page.getByTestId("mode-formatted").click();
  await page.evaluate(() => {
    const e = (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor;
    e.setValue(e.getValue() + "# Files\n");
    e.setSelection(e.getValue().length);
  });
}

async function attach(page: Page, file: { name: string; mimeType: string; buffer: Buffer }) {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("menuitem", { name: "Insert" }).click();
  await page.getByRole("menuitem", { name: /Attach file/ }).click();
  (await chooser).setFiles(file);
}

test("a big binary and big text are chips and are not read when the note opens", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await start(page);
  await attach(page, { name: "big.bin", mimeType: "", buffer: noise(6 * 1024 * 1024) });
  await attach(page, {
    name: "huge.pdf",
    mimeType: "application/pdf",
    buffer: noise(8 * 1024 * 1024),
  });
  await attach(page, {
    name: "big.txt",
    mimeType: "text/plain",
    buffer: Buffer.alloc(6 * 1024 * 1024, "a"),
  });
  await attach(page, { name: "a.svg", mimeType: "image/svg+xml", buffer: Buffer.from("<svg/>") });
  await attach(page, { name: "a.html", mimeType: "text/html", buffer: Buffer.from("<p>x</p>") });
  await expect(page.getByTestId("attachment-chip")).toHaveCount(5);
  await expect(page.getByTestId("embed").locator(".cm-content")).toHaveCount(0);

  // Reopen the note with the reads recorded: no attachment is read in full.
  await page.evaluate(async () => {
    await (window as unknown as { __postapadTest: TestHook }).__postapadTest.recordBlobReads();
  });
  const text = await editor(page);
  await page.evaluate(() => {
    const e = (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor;
    e.setValue("x");
  });
  await expect(page.getByTestId("attachment-chip")).toHaveCount(0);
  await page.evaluate((t) => {
    (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.setValue(t);
  }, text);
  await expect(page.getByTestId("attachment-chip")).toHaveCount(5);
  expect(
    await page.evaluate(() =>
      (window as unknown as { __postapadTest: TestHook }).__postapadTest.blobReads(),
    ),
  ).toEqual([]);
  for (const box of await page.getByTestId("embed").all()) {
    await expect(box).toHaveAttribute("data-state", "file");
  }
});

test("Insert text file refuses a file above the limit", async ({ page }) => {
  test.setTimeout(60_000);
  await start(page);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("menuitem", { name: "Format" }).click();
  await page.getByRole("menuitem", { name: /Insert text file/ }).click();
  (await chooser).setFiles({
    name: "too big.txt",
    mimeType: "text/plain",
    buffer: Buffer.alloc(5 * 1024 * 1024 + 1, "a"),
  });
  await expect(page.getByText(/too big to edit in a note/)).toBeVisible();
  expect(await editor(page)).not.toContain("![[");
  expect(
    await page.evaluate(() => {
      const h = (window as unknown as { __postapadTest: TestHook }).__postapadTest;
      return h.blobNames(h.ids()[0]!);
    }),
  ).toEqual([]);
});

test("text above 1 MB opens in the box with a notice", async ({ page }) => {
  await start(page);
  await attach(page, {
    name: "mid.txt",
    mimeType: "text/plain",
    buffer: Buffer.alloc(1100 * 1024, "b"),
  });
  const box = page.getByTestId("embed");
  await expect(box).toHaveAttribute("data-state", "ready");
  await expect(box.locator(".cm-embed-status")).toContainText("Large file");
  await expect(page.getByTestId("attachment-chip")).toHaveCount(0);
});
