import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";

// Receiving without a relay (a share file, an encrypted share file, QR codes) and showing notes as QR codes from the
// Share dialog. A saved file is fed back through the Receive dialog, so both ends are the real UI.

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

async function openShare(page: Page) {
  await page.getByRole("menuitem", { name: "File" }).click();
  await page.getByRole("menuitem", { name: /Share notes/ }).click();
  await expect(page.getByTestId("share-dialog")).toBeVisible();
}
async function openReceive(page: Page, name: RegExp = /Receive from devices/) {
  await page.getByRole("menuitem", { name: "File" }).click();
  await page.getByRole("menuitem", { name }).click();
  await expect(page.getByTestId("receive-dialog")).toBeVisible();
}
async function saveShare(page: Page): Promise<string> {
  const [dl] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("share-dialog-confirm").click(),
  ]);
  const path = await dl.path();
  await page.getByTestId("share-dialog-confirm").click(); // Done
  await expect(page.getByTestId("share-dialog")).toBeHidden();
  return path!;
}

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
});

test("a saved share file opens in the Receive dialog and never overwrites a different note", async ({
  page,
}) => {
  const id = await newNote(page, "# Plan\noriginal\n");
  await openShare(page);
  const file = await saveShare(page);

  // The same note is already here: nothing new is added.
  await openReceive(page);
  await page.getByTestId("local-file-input").setInputFiles(file);
  await expect(page.getByTestId("local-done")).toContainText("1 already here");
  await page.getByTestId("receive-close").click();

  // The note changes; the file now holds a different note with the same id.
  await page.evaluate(
    (i) =>
      (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.setBody(
        i,
        "# Plan\nchanged here\n",
      ),
    id,
  );
  await openReceive(page);
  await page.getByTestId("local-file-input").setInputFiles(file);
  await expect(page.getByTestId("local-choice")).toBeVisible();
  await page.getByTestId("local-import").click();
  await expect(page.getByTestId("local-done")).toContainText("1 kept as copies");
  expect(await hook(page, (h) => h.ids())).toHaveLength(2);
  expect(
    await page.evaluate(
      (i) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.text(i),
      id,
    ),
  ).toContain("changed here");
});

test("an encrypted share file asks for the passphrase and opens with the right one only", async ({
  page,
}) => {
  await newNote(page, "# Secret\nfor you\n");
  await openShare(page);
  await page.getByTestId("share-output-encrypted").check();
  await page.getByTestId("share-pass-own").check();
  await page.getByTestId("share-passphrase-own").fill("correct horse battery");
  const file = await saveShare(page);

  await openReceive(page);
  await page.getByTestId("local-file-input").setInputFiles(file);
  await page.getByTestId("local-passphrase").fill("not the passphrase");
  await page.getByTestId("local-pass-open").click();
  await expect(page.getByTestId("local-pass-error")).toBeVisible();
  await page.getByTestId("local-passphrase").fill("correct horse battery");
  await page.getByTestId("local-pass-open").click();
  await expect(page.getByTestId("local-done")).toContainText("already here");
  // The passphrase never reaches the address bar.
  expect(page.url()).not.toContain("correct");
});

test("a zip that is not a share bundle is refused with a pointer to Import", async ({ page }) => {
  await openReceive(page);
  await page.getByTestId("local-file-input").setInputFiles({
    name: "other.zip",
    mimeType: "application/zip",
    // An empty zip: end-of-central-directory record only.
    buffer: Buffer.from([0x50, 0x4b, 0x05, 0x06, ...new Array(18).fill(0)]),
  });
  await expect(page.getByTestId("local-error")).toBeVisible();
});

test("the Share dialog shows the notes as QR codes, without attachments by default", async ({
  page,
}) => {
  await newNote(page, "# Small\nshort\n");
  await openShare(page);
  await page.getByTestId("share-output-qr").check();
  await expect(page.getByTestId("share-attachments")).not.toBeChecked();
  await expect(page.getByTestId("share-qr-plain-note")).toBeVisible();
  await page.getByTestId("share-dialog-confirm").click();
  await expect(page.getByTestId("qr-canvas")).toBeVisible();
  // The code fits inside the dialog (it used to be wider than the 560px dialog).
  const dialogBox = (await page.getByTestId("share-dialog").boundingBox())!;
  const qrBox = (await page.getByTestId("qr-canvas").boundingBox())!;
  expect(qrBox.x).toBeGreaterThanOrEqual(dialogBox.x);
  expect(qrBox.x + qrBox.width).toBeLessThanOrEqual(dialogBox.x + dialogBox.width);
  expect(Math.abs(qrBox.width - qrBox.height)).toBeLessThan(1);
  await page.getByTestId("qr-send-close").click();
  await expect(page.getByTestId("share-dialog")).toBeHidden();
});

test("File > Scan QR codes opens the Receive dialog and starts the camera", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => {
          throw new DOMException("no camera", "NotFoundError");
        },
      },
    });
  });
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await openReceive(page, /Scan QR codes/);
  await expect(page.getByTestId("qr-receiver")).toBeVisible();
  await expect(page.getByTestId("qr-receiver")).toHaveAttribute("data-phase", "unsupported");
});
