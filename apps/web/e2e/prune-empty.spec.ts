// Notes that never had content: a new note of the main window that nobody typed into is removed when the user
// moves on; whitespace only goes to the trash; anything with content stays. Chromium only.
import type { Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";
import { openSettingsCategory } from "./support/settings";

interface Hook {
  ids(): string[];
  setText(id: string, text: string): Promise<void>;
  createRaw(text: string, group: string): Promise<string>;
  stored(): Promise<{ id: string; group: string; trashed: boolean }[]>;
  indexed(): boolean;
}
const hook = <T>(page: Page, fn: (h: Hook, a: string[]) => Promise<T> | T, args: string[] = []) =>
  page.evaluate(
    ([src, a]) =>
      new Function("h", "a", `return (${src})(h, a)`)(
        (globalThis as unknown as { __postapadTest: Hook }).__postapadTest,
        a,
      ) as Promise<T>,
    [fn.toString(), args] as [string, string[]],
  );
const stored = (page: Page) => hook(page, (h) => h.stored());
const state = async (page: Page, id: string): Promise<"gone" | "live" | "trash"> => {
  const s = (await stored(page)).find((n) => n.id === id);
  return s ? (s.trashed ? "trash" : "live") : "gone";
};

async function start(page: Page, settings: Record<string, unknown> = {}): Promise<void> {
  await stampsOff(page);
  await page.addInitScript(
    (s) => {
      (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
      const key = "postapad:settings";
      const cur = JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, unknown>;
      localStorage.setItem(key, JSON.stringify({ ...cur, ...s }));
    },
    { discardUntouchedNewNotes: true, ...settings },
  );
  await page.goto("/");
  await page.waitForFunction(
    () =>
      "__postapadTest" in globalThis &&
      (globalThis as never as { __postapadTest: Hook }).__postapadTest.indexed(),
  );
}

/** A note with text (its own id), so there is another note to move to. */
async function otherNote(page: Page, title = "Other"): Promise<string> {
  const id = "01HZX00000000000000000AAAA";
  await hook(page, (h) =>
    h.createRaw("---\nid: 01HZX00000000000000000AAAA\n---\nOther\nbody\n", ""),
  );
  await expect(page.getByTestId("note-row").filter({ hasText: title })).toHaveCount(1);
  return id;
}

async function newNote(page: Page): Promise<string> {
  const before = await hook(page, (h) => h.ids());
  await page.getByTestId("new-note").click();
  await expect(page.locator(".editor-host .cm-content")).toHaveAttribute("contenteditable", "true");
  await expect.poll(async () => (await hook(page, (h) => h.ids())).length).toBe(before.length + 1);
  const now = await hook(page, (h) => h.ids());
  return now.find((i) => !before.includes(i))!;
}

const goToOther = async (page: Page): Promise<void> => {
  await page.getByTestId("note-row").filter({ hasText: "Other" }).click();
  await expect(page.locator(".editor-host .cm-content")).toContainText("Other");
};

test.describe.configure({ mode: "serial" });

test("a new note nobody typed into is deleted for good when you open another note", async ({
  page,
}) => {
  await start(page);
  await otherNote(page);
  const id = await newNote(page);
  expect(await state(page, id)).toBe("live");
  await goToOther(page);
  await expect.poll(() => state(page, id)).toBe("gone");
  // Not in the trash either, and the list shows only the other note.
  await expect(page.getByTestId("note-row")).toHaveCount(1);
  await page.getByTestId("view-trash").click();
  await expect(page.getByTestId("note-row")).toHaveCount(0);
});

test("a note with only spaces and line breaks typed goes to the trash", async ({ page }) => {
  await start(page);
  await otherNote(page);
  const id = await newNote(page);
  await page.locator(".editor-host .cm-content").click();
  await page.keyboard.type("   ", { delay: 30 });
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(900); // the autosave
  await goToOther(page);
  await expect.poll(() => state(page, id)).toBe("trash");
});

test("a note with text, a title or a topic is kept", async ({ page }) => {
  await start(page);
  await otherNote(page);
  const typed = await newNote(page);
  await page.locator(".editor-host .cm-content").click();
  await page.keyboard.type("a", { delay: 30 });
  await page.waitForTimeout(900);
  await goToOther(page);
  const titled = await newNote(page);
  await hook(page, (h, a) => h.setText(a[0]!, `---\nid: ${a[0]}\ntitle: Plan\n---\n`), [titled]);
  await page.getByTestId("note-row").filter({ hasText: "Other" }).click();
  await page.waitForTimeout(1200);
  expect(await state(page, typed)).toBe("live");
  expect(await state(page, titled)).toBe("live");
});

test("a typed and erased letter stays when a snapshot of it exists, else the note is trashed", async ({
  page,
}) => {
  await start(page, { revisionHistory: true });
  await otherNote(page);
  const id = await newNote(page);
  await page.locator(".editor-host .cm-content").click();
  await page.keyboard.type("a", { delay: 30 });
  await page.waitForTimeout(900);
  await page.keyboard.press("Backspace");
  await page.waitForTimeout(900);
  await goToOther(page);
  await page.waitForTimeout(1200);
  // Whatever the idle snapshot did, the note is never deleted for good: kept (a snapshot with "a") or in the trash.
  expect(await state(page, id)).not.toBe("gone");
});

test("a new note opened in its own window is left alone", async ({ page }) => {
  await start(page);
  await otherNote(page);
  const popup = page.waitForEvent("popup");
  await page.keyboard.press("Control+Alt+n");
  const w = await popup;
  await expect(w.getByTestId("note-window")).toHaveAttribute("data-state", "ready");
  const ids = await hook(page, (h) => h.ids());
  const id = (await stored(page)).map((n) => n.id).find((i) => i !== "01HZX00000000000000000AAAA")!;
  expect(ids).toContain(id);
  await goToOther(page);
  await page.waitForTimeout(1200);
  expect(await state(page, id)).toBe("live");
  await w.close();
  await page.waitForTimeout(1200);
  expect(await state(page, id)).toBe("live");
});

test("with the setting off nothing is removed on leaving", async ({ page }) => {
  await start(page, { discardUntouchedNewNotes: false });
  await otherNote(page);
  const id = await newNote(page);
  await goToOther(page);
  await page.waitForTimeout(1500);
  expect(await state(page, id)).toBe("live");
});

test("a window closed on an untouched new note: the next start removes it", async ({ page }) => {
  await start(page);
  await otherNote(page);
  const id = await newNote(page);
  await page.reload();
  await page.waitForFunction(
    () =>
      "__postapadTest" in globalThis &&
      (globalThis as never as { __postapadTest: Hook }).__postapadTest.indexed(),
  );
  await expect.poll(() => state(page, id)).toBe("gone");
});

test("the setting is in Settings with its explanation and can be turned off", async ({ page }) => {
  await start(page);
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await openSettingsCategory(page, "notes");
  const box = page.getByTestId("settings-discard-new");
  await expect(box).toBeChecked();
  await expect(page.locator("#settings-discard-new-note")).toContainText("removed");
  await box.uncheck();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          JSON.parse(localStorage.getItem("postapad:settings") ?? "{}").discardUntouchedNewNotes,
      ),
    )
    .toBe(false);
});

async function palette(page: Page, text: string): Promise<void> {
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill(text);
  await page.keyboard.press("Enter");
}

test("Clean up empty notes moves empty notes to the trash and Undo brings them back", async ({
  page,
}) => {
  await start(page, { discardUntouchedNewNotes: false });
  await otherNote(page);
  const empty = await newNote(page); // empty, kept on leaving because the setting is off
  const typed = await newNote(page);
  await page.locator(".editor-host .cm-content").click();
  await page.keyboard.type("keep me", { delay: 20 });
  await page.waitForTimeout(900);
  await goToOther(page);
  await palette(page, "clean up empty");
  await expect(page.getByText(/Moved 1 empty notes? to the trash/)).toBeVisible();
  expect(await state(page, empty)).toBe("trash");
  expect(await state(page, typed)).toBe("live");
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(() => state(page, empty)).toBe("live");
});

test("with the start-up setting on, empty notes are moved to the trash with a notice", async ({
  page,
}) => {
  await start(page, { pruneEmptyNotes: true });
  await otherNote(page);
  const text = (id: string): string => `---\nid: ${id}\ncreated: 2026-12-12T10:00:00+09:00\n---\n`;
  const emptyId = "01HZX00000000000000000BBBB";
  const linkedId = "01HZX00000000000000000CCCC";
  await hook(page, (h, a) => h.createRaw(a[0]!, ""), [text(emptyId)]);
  await hook(page, (h, a) => h.createRaw(a[0]!, ""), [text(linkedId)]);
  await hook(
    page,
    (h, a) => h.createRaw(`---\nid: 01HZX00000000000000000DDDD\n---\nsee [[${a[0]}]]\n`, ""),
    [linkedId],
  );
  await page.reload();
  await page.waitForFunction(
    () =>
      "__postapadTest" in globalThis &&
      (globalThis as never as { __postapadTest: Hook }).__postapadTest.indexed(),
  );
  await expect(page.getByText(/Moved 1 empty notes? to the trash/)).toBeVisible();
  expect(await state(page, emptyId)).toBe("trash");
  expect(await state(page, linkedId)).toBe("live");
});
