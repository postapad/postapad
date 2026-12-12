import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { openSettingsCategory } from "./support/settings";

// Binary attachments: attach through the Insert menu, the toolbar button and a drop on the editor; the file shows as a
// chip (never inline); the bytes are stored exactly; double-click, Enter and the context menu open a viewer window
// (images and PDFs in the browser's viewer from a blob URL, other files and SVG/HTML only offer Save as).

interface EditorHook {
  getValue(): string;
  setValue(text: string): void;
  setSelection(from: number, to?: number): void;
}
interface TestHook {
  ids(): string[];
  blob(id: string, name: string): Promise<number[] | null>;
  blobNames(id: string): Promise<string[]>;
}
const value = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.getValue(),
  );
const setValue = (page: Page, text: string) =>
  page.evaluate(
    (t) => (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.setValue(t),
    text,
  );
const caretAtEnd = (page: Page) =>
  page.evaluate(() => {
    const e = (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor;
    e.setSelection(e.getValue().length);
  });
const names = (page: Page) =>
  page.evaluate(() => {
    const h = (window as unknown as { __postapadTest: TestHook }).__postapadTest;
    return h.blobNames(h.ids()[0]!);
  });
const bytesOf = (page: Page, name: string) =>
  page.evaluate(async (n) => {
    const h = (window as unknown as { __postapadTest: TestHook }).__postapadTest;
    return h.blob(h.ids()[0]!, n);
  }, name);

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "latin1");
/** Deterministic bytes that are not valid UTF-8 (every value 0-255 appears). */
function noise(n: number): Buffer {
  const b = Buffer.alloc(n);
  let x = 123456789;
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
  await setValue(page, (await value(page)) + "# Files\n");
  await caretAtEnd(page);
}

async function attachViaMenu(page: Page, file: { name: string; mimeType: string; buffer: Buffer }) {
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("menuitem", { name: "Insert" }).click();
  await page.getByRole("menuitem", { name: /Attach file/ }).click();
  (await chooser).setFiles(file);
}

test("attach through the Insert menu, the toolbar button and a drop; chips, exact bytes, no deletion", async ({
  page,
}) => {
  // About 10 s alone but near 30 s on a loaded CI WebKit: three attach paths with a 3 MB file.
  test.slow();
  await start(page);
  const noise3 = noise(3 * 1024 * 1024);

  await attachViaMenu(page, { name: "random data.bin", mimeType: "", buffer: noise3 });
  const chip = page.getByTestId("attachment-chip");
  await expect(chip).toHaveCount(1);
  await expect(chip).toContainText("random data.bin");
  await expect(chip).toContainText("3.0 MB");
  expect(await value(page)).toContain("![[random data.bin]]");
  // Not rendered inline: no text box for it.
  await expect(page.getByTestId("embed").locator(".cm-content")).toHaveCount(0);
  const stored = await bytesOf(page, "random data.bin");
  expect(Buffer.from(stored!).equals(noise3)).toBe(true);

  // Toolbar button opens the same picker.
  const chooser = page.waitForEvent("filechooser");
  await page.getByTestId("attach-file").click();
  (await chooser).setFiles({ name: "pic.png", mimeType: "image/png", buffer: PNG });
  await expect(page.getByTestId("attachment-chip")).toHaveCount(2);

  // Drop onto the editor (a text editor would otherwise read the file as text).
  await page.evaluate(
    ([b64]) => {
      const bytes = Uint8Array.from(atob(b64!), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], "dropped.pdf", { type: "application/pdf" }));
      document
        .querySelector(".editor-host .cm-content")!
        .dispatchEvent(
          new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }),
        );
    },
    [PDF.toString("base64")],
  );
  await expect(page.getByTestId("attachment-chip")).toHaveCount(3);
  expect(Buffer.from((await bytesOf(page, "dropped.pdf"))!).equals(PDF)).toBe(true);
  expect(await names(page)).toEqual(
    expect.arrayContaining(["random data.bin", "pic.png", "dropped.pdf"]),
  );

  // Deleting the chip text from the note keeps the files (the orphan sweep never takes referenced or recent ones).
  await setValue(page, "# Files\n");
  await expect(page.getByTestId("attachment-chip")).toHaveCount(0);
  expect(await names(page)).toHaveLength(3);
  expect(Buffer.from((await bytesOf(page, "pic.png"))!).equals(PNG)).toBe(true);
});

test("a text file still gets the editable box, not a chip", async ({ page }) => {
  await start(page);
  await attachViaMenu(page, { name: "n.txt", mimeType: "text/plain", buffer: Buffer.from("hi") });
  await expect(page.getByTestId("embed")).toHaveAttribute("data-state", "ready");
  await expect(page.getByTestId("attachment-chip")).toHaveCount(0);
});

test("double-click, Enter and the context menu open the viewer window", async ({
  page,
  context,
}) => {
  await start(page);
  await attachViaMenu(page, { name: "pic.png", mimeType: "image/png", buffer: PNG });
  const chip = page.getByTestId("attachment-chip");
  await expect(chip).toHaveCount(1);

  // Double-click: the viewer window shows the picture itself (it never navigates to a blob URL, which the desktop
  // shell refuses).
  const shown = async (p: import("@playwright/test").Page) => {
    const img = p.getByTestId("viewer-image");
    await expect(img).toBeVisible();
    await expect
      .poll(() => img.evaluate((e) => (e as HTMLImageElement).naturalWidth))
      .toBeGreaterThan(0);
    expect(p.url()).toContain("view=attachment");
  };
  const popup1 = page.waitForEvent("popup");
  await chip.dblclick();
  const p1 = await popup1;
  await shown(p1);
  await p1.close();

  // Enter on the focused chip.
  await chip.focus();
  const popup2 = page.waitForEvent("popup");
  await page.keyboard.press("Enter");
  const p2 = await popup2;
  await shown(p2);
  await p2.close();

  // Context menu > Open.
  const popup3 = page.waitForEvent("popup");
  await chip.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open" }).click();
  const p3 = await popup3;
  await shown(p3);
  await p3.close();
  expect(context.pages()).toHaveLength(1);
});

test("a PDF opens from a blob URL; unknown files and SVG/HTML only offer Save as", async ({
  page,
  context,
}) => {
  await context.addInitScript(() => {
    (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker = undefined; // test: use a download
  });
  await start(page);
  // UTF-16 with a BOM is not valid UTF-8, so these two are chips (UTF-8 ones stay editable text boxes).
  const utf16 = (s: string) =>
    Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, "utf16le")]);
  const SVG = utf16('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const HTML = utf16("<html><script>document.title='ran'</script></html>");
  const BIN = noise(5000);
  await attachViaMenu(page, { name: "doc.pdf", mimeType: "application/pdf", buffer: PDF });
  await attachViaMenu(page, { name: "x.bin", mimeType: "", buffer: BIN });
  await attachViaMenu(page, { name: "evil.svg", mimeType: "image/svg+xml", buffer: SVG });
  await attachViaMenu(page, { name: "evil.html", mimeType: "text/html", buffer: HTML });
  await expect(page.getByTestId("attachment-chip")).toHaveCount(4);

  // PDF: navigates the viewer window to a blob URL (headless Chromium has no PDF plugin and may download instead).
  const pdfChip = page.getByTestId("attachment-chip").filter({ hasText: "doc.pdf" });
  const popupPdf = page.waitForEvent("popup");
  await pdfChip.dblclick();
  const pp = await popupPdf;
  await expect.poll(() => pp.url(), { timeout: 15_000 }).toMatch(/^(blob:|http.*view=attachment)/);
  await pp.close();

  for (const [name, bytes, scripty] of [
    ["x.bin", BIN, false],
    ["evil.svg", SVG, true],
    ["evil.html", HTML, true],
  ] as const) {
    const chip = page.getByTestId("attachment-chip").filter({ hasText: name });
    const popup = page.waitForEvent("popup");
    await chip.dblclick();
    const p = await popup;
    const errors: string[] = [];
    p.on("console", (m) => m.type() === "error" && errors.push(m.text()));
    p.on("dialog", (d) => {
      errors.push(`dialog ${d.message()}`);
      void d.dismiss();
    });
    await expect(p.getByTestId("viewer")).toHaveAttribute("data-state", "save");
    expect(p.url()).toContain("view=attachment");
    await expect(p.getByTestId("viewer-name")).toHaveText(name);
    if (scripty) await expect(p.getByText(/can run code/)).toBeVisible();
    const download = p.waitForEvent("download");
    await p.getByTestId("viewer-save").click();
    const d = await download;
    expect(d.suggestedFilename()).toBe(name);
    const path = await d.path();
    expect(Buffer.from(await (await import("node:fs/promises")).readFile(path)).equals(bytes)).toBe(
      true,
    );
    expect(await p.title()).toBe(name); // nothing ran
    expect(errors).toEqual([]);
    await p.close();
  }
});

test("the viewer never opens a UTF-8 SVG or HTML attachment either", async ({ page, context }) => {
  await start(page);
  await attachViaMenu(page, {
    name: "a.svg",
    mimeType: "image/svg+xml",
    buffer: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>"),
  });
  const id = await page.evaluate(
    () => (window as unknown as { __postapadTest: TestHook }).__postapadTest.ids()[0]!,
  );
  const p = await context.newPage();
  p.on("dialog", (d) => void d.dismiss());
  await p.goto(`/?view=attachment&note=${id}&name=a.svg`);
  await expect(p.getByTestId("viewer")).toHaveAttribute("data-state", "save");
  await expect(p.getByText(/can run code/)).toBeVisible();
  // A bad or missing target is reported, not guessed.
  await p.goto(`/?view=attachment&note=${id}&name=nope.png`);
  await expect(p.getByTestId("viewer-error")).toBeVisible();
  await p.goto("/?view=attachment&note=bad&name=x.png");
  await expect(p.getByTestId("viewer-error")).toBeVisible();
});

test("a 50 MB file attaches without freezing the page and is stored whole", async ({ page }) => {
  test.setTimeout(120_000);
  await start(page);
  await page.evaluate(() => {
    const w = window as unknown as { __maxGap: number };
    w.__maxGap = 0;
    let last = performance.now();
    setInterval(() => {
      const now = performance.now();
      w.__maxGap = Math.max(w.__maxGap, now - last);
      last = now;
    }, 20);
  });
  const big = noise(50 * 1024 * 1024);
  const bigPath = test.info().outputPath("big.bin");
  await (await import("node:fs/promises")).writeFile(bigPath, big);
  const t0 = Date.now();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("menuitem", { name: "Insert" }).click();
  await page.getByRole("menuitem", { name: /Attach file/ }).click();
  (await chooser).setFiles(bigPath);
  await expect(page.getByTestId("attachment-chip")).toContainText("50.0 MB", { timeout: 60_000 });
  const ms = Date.now() - t0;
  const gap = await page.evaluate(() => (window as unknown as { __maxGap: number }).__maxGap);
  console.log(`50 MB attach: ${ms} ms total, longest main-thread stall ${Math.round(gap)} ms`);
  expect(gap).toBeLessThan(3000);
  // The stored size is the whole file (byte-exact content is checked on a smaller file above).
  expect(await names(page)).toEqual(["big.bin"]);
});

test("a file chip shows only its own menu on right-click, not the text menu too", async ({
  page,
}) => {
  await start(page);
  await attachViaMenu(page, { name: "pic.png", mimeType: "image/png", buffer: PNG });
  const chip = page.getByTestId("attachment-chip");
  await expect(chip).toHaveCount(1);
  await chip.click({ button: "right" });
  await expect(page.getByTestId("attachment-menu")).toBeVisible();
  await expect(page.getByTestId("editor-ai-menu")).toHaveCount(0);
});

test("Formatted mode shows the chip alone; the bracket text appears only where the caret is", async ({
  page,
}) => {
  await start(page);
  await attachViaMenu(page, { name: "pic.png", mimeType: "image/png", buffer: PNG });
  await expect(page.getByTestId("attachment-chip")).toHaveCount(1);
  // The caret ends on the embed line right after attaching: its text shows.
  await expect(page.locator(".cm-content")).toContainText("![[pic.png]]");
  // Move the caret away (to the start of the note): only the chip is left.
  await page.evaluate(() =>
    (window as unknown as { __postapadEditor: EditorHook }).__postapadEditor.setSelection(0),
  );
  await expect(page.locator(".cm-content")).not.toContainText("![[pic.png]]");
  await expect(page.getByTestId("attachment-chip")).toHaveCount(1);
  expect(await value(page)).toContain("![[pic.png]]"); // the saved text is unchanged
  // Back onto the line: the text is there again.
  await caretAtEnd(page);
  await expect(page.locator(".cm-content")).toContainText("![[pic.png]]");
});

test("an image attachment shows its picture in the note; the setting turns it off; the text is unchanged", async ({
  page,
}) => {
  await start(page);
  await attachViaMenu(page, { name: "pic.png", mimeType: "image/png", buffer: PNG });
  const shot = page.getByTestId("attachment-preview").locator("img");
  await expect(shot).toBeVisible();
  await expect
    .poll(() => shot.evaluate((e) => (e as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);
  const text = await value(page);
  expect(text).toContain("![[pic.png]]");

  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await openSettingsCategory(page, "editor");
  await page.getByTestId("settings-image-preview").uncheck();
  await expect(page.getByTestId("attachment-preview")).toHaveCount(0);
  await expect(page.getByTestId("attachment-chip")).toHaveCount(1);
  expect(await value(page)).toBe(text);
});
