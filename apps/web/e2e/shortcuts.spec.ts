// File shortcuts (new note, save now) and the note list keys (Delete to trash, A to archive).
import { ulid } from "@postapad/core";
import { expect, test } from "./fixtures";
import { seedNotes } from "./support/seed";

const note = (title: string) =>
  `---\nid: ${ulid()}\ncreated: 2026-01-01T00:00:00Z\npostapad: 1\n---\n# ${title}\n\nbody\n`;

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await seedNotes(page, [note("Alpha"), note("Beta"), note("Gamma")]);
  await page.reload();
  await page.getByTestId("note-row").first().waitFor();
});

const titles = (page: import("@playwright/test").Page) =>
  page.getByTestId("note-row").getByTestId("note-title").allTextContents();

/** Reloads as an installed app window (display-mode standalone): only there does the browser pass Ctrl+N on. */
async function asAppWindow(page: import("@playwright/test").Page): Promise<void> {
  await page.addInitScript(() => {
    const real = window.matchMedia.bind(window);
    window.matchMedia = (q: string) =>
      /display-mode:\s*standalone/.test(q)
        ? ({
            matches: true,
            media: q,
            onchange: null,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            addListener: () => undefined,
            removeListener: () => undefined,
            dispatchEvent: () => false,
          } as MediaQueryList)
        : real(q);
  });
  await page.reload();
  await page.getByTestId("note-row").first().waitFor();
}

/** Reloads as a Mac (Cmd shortcuts, the "delete" key is Backspace). */
async function asMac(page: import("@playwright/test").Page): Promise<void> {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { get: () => "MacIntel" });
    Object.defineProperty(navigator, "userAgentData", { get: () => undefined });
  });
  await page.reload();
  await page.getByTestId("note-row").first().waitFor();
}

test("Ctrl+N creates a note and puts the cursor in the editor", async ({ page }) => {
  await asAppWindow(page);
  const before = (await titles(page)).length;
  await page.locator(".note-open").first().focus();
  await page.keyboard.press("Control+KeyN");
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  await expect(page.locator(".cm-content")).toBeFocused();
  await page.keyboard.type("Typed right away");
  await expect(page.locator(".cm-content")).toContainText("Typed right away");
});

test("File > New note works from the menu and focuses the editor", async ({ page }) => {
  await asAppWindow(page);
  const before = (await titles(page)).length;
  await page.getByRole("menuitem", { name: "File" }).click();
  await expect(page.getByTestId("cmd-file.newNote")).toContainText("Ctrl+N");
  await expect(page.getByRole("menuitem", { name: /^Save/ })).toContainText("Ctrl+S");
  await page.getByTestId("cmd-file.newNote").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  await expect(page.locator(".cm-content")).toBeFocused();
});

test("in a browser tab, which keeps Ctrl+N for a new window, New note is Alt+N", async ({
  page,
}) => {
  await page.getByRole("menuitem", { name: "File" }).click();
  await expect(page.getByTestId("cmd-file.newNote")).toContainText("Alt+N");
  await expect(page.getByTestId("cmd-file.newNote")).not.toContainText("Ctrl+N");
  await expect(page.getByRole("menuitem", { name: /^Save/ })).toContainText("Ctrl+S");
  await page.keyboard.press("Escape");
  const before = (await titles(page)).length;
  await page.locator(".note-open").first().focus();
  await page.keyboard.press("Alt+KeyN");
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  await expect(page.locator(".cm-content")).toBeFocused();
});

test("on a Mac in a browser tab, New note is Ctrl+Option+N", async ({ page }) => {
  await asMac(page);
  await page.getByRole("menuitem", { name: "File" }).click();
  await expect(page.getByTestId("cmd-file.newNote")).toContainText("Ctrl+Option+N");
  await page.keyboard.press("Escape");
  const before = (await titles(page)).length;
  await page.locator(".note-open").first().focus();
  await page.keyboard.press("Control+Alt+KeyN");
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
});

test("Ctrl+S in the middle of a Korean syllable saves the finished syllable once, after the commit", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "drives the IME through the Chrome DevTools Protocol");
  await page.getByTestId("note-row").first().getByTestId("note-title").click();
  // The note loads asynchronously: keys typed while the editor is still read-only would go nowhere.
  await expect(page.locator(".cm-content")).toHaveAttribute("contenteditable", "true");
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" ");
  await page.evaluate(() => {
    (window as unknown as { __saveKeys: boolean[] }).__saveKeys = [];
    window.addEventListener("keydown", (e) => {
      if (e.ctrlKey && e.code === "KeyS")
        (window as unknown as { __saveKeys: boolean[] }).__saveKeys.push(e.defaultPrevented);
    });
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "하", selectionStart: 1, selectionEnd: 1 });
  await page.keyboard.press("Control+KeyS");
  // Blocked (no browser save dialog) but not run on the half-composed text.
  expect(
    await page.evaluate(() => (window as unknown as { __saveKeys: boolean[] }).__saveKeys),
  ).toEqual([true]);
  await page.waitForTimeout(300);
  await expect(page.getByTestId("toast")).toHaveCount(0);
  await cdp.send("Input.insertText", { text: "한" }); // commits the syllable
  await expect(page.getByTestId("toast")).toContainText("Saved");
  await expect(page.locator(".cm-content")).toContainText(" 한");
  await page.reload();
  await page.getByTestId("note-row").first().waitFor();
  await page.getByTestId("note-row").first().getByTestId("note-title").click();
  await expect(page.locator(".cm-content")).toContainText(" 한");
  expect((await page.locator(".cm-content").innerText()).split("한").length - 1).toBe(1);
});

test("Ctrl+S saves now, shows Saved and never reaches the browser's save dialog", async ({
  page,
}) => {
  await page.evaluate(() => {
    (window as unknown as { __prevented: boolean[] }).__prevented = [];
    // Capture on window, registered after the app's own: it sees the event once the app has handled it.
    window.addEventListener(
      "keydown",
      (e) => {
        if (e.ctrlKey && e.code === "KeyS")
          (window as unknown as { __prevented: boolean[] }).__prevented.push(e.defaultPrevented);
      },
      true,
    );
  });
  await page.getByTestId("note-row").first().getByTestId("note-title").click();
  // The note loads asynchronously: keys typed while the editor is still read-only would go nowhere.
  await expect(page.locator(".cm-content")).toHaveAttribute("contenteditable", "true");
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" saved-now");
  await expect(page.locator(".cm-content")).toContainText("saved-now");
  await page.keyboard.press("Control+KeyS");
  await expect(page.getByTestId("toast")).toContainText("Saved");
  expect(
    await page.evaluate(() => (window as unknown as { __prevented: boolean[] }).__prevented),
  ).toEqual([true]);
  // Stored without waiting for the debounce: a reload right away keeps the text.
  await page.reload();
  await page.getByTestId("note-row").first().waitFor();
  await page.getByTestId("note-row").first().getByTestId("note-title").click();
  await expect(page.locator(".cm-content")).toContainText("saved-now");
});

test("Delete in the list moves the note to the trash and Undo brings it back", async ({ page }) => {
  expect(await titles(page)).toHaveLength(3);
  const first = (await titles(page))[0]!;
  await page.locator(".note-open").first().focus();
  await page.keyboard.press("Delete");
  await expect(page.getByTestId("note-row")).toHaveCount(2);
  await expect(page.getByTestId("toast")).toContainText("Moved to trash");
  // The keyboard stays in the list, on the row that took its place.
  await expect(page.locator(".note-row .note-open:focus")).toHaveCount(1);
  await page.getByTestId("toast-action").click();
  await expect(page.getByTestId("note-row")).toHaveCount(3);
  expect(await titles(page)).toContain(first);
});

test("on a Mac the delete key (Backspace) in the list also moves the note to the trash", async ({
  page,
}) => {
  await asMac(page);
  await page.locator(".note-open").first().focus();
  await page.keyboard.press("Backspace");
  await expect(page.getByTestId("note-row")).toHaveCount(2);
  await expect(page.getByTestId("toast")).toContainText("Moved to trash");
});

test("A in the list archives and unarchives; typing the letter in the editor does not", async ({
  page,
}) => {
  await page.locator(".note-open").first().focus();
  await page.keyboard.press("a");
  await expect(page.getByTestId("note-row")).toHaveCount(2);
  await page.getByTestId("view-archive").click();
  await expect(page.getByTestId("note-row")).toHaveCount(1);
  await page.locator(".note-open").first().focus();
  await page.keyboard.press("a");
  await expect(page.getByTestId("note-row")).toHaveCount(0);
  await page.getByTestId("view-notes").click();
  await expect(page.getByTestId("note-row")).toHaveCount(3);

  await page.getByTestId("note-row").first().getByTestId("note-title").click();
  // A click on a note acts after a moment (a double click may follow): wait until the note is open, or the editor
  // below is still the empty one and typing into it would start a new note.
  await expect(page.getByTestId("note-row").first()).toHaveAttribute("data-selected", "true");
  await page.locator(".cm-content").click();
  await page.keyboard.type("a Delete");
  await page.keyboard.press("Delete");
  await expect(page.getByTestId("note-row")).toHaveCount(3);
});
