import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  edValue,
  editor,
  expect,
  killSidecar,
  mdFiles,
  newNote,
  readAll,
  settled,
  test,
} from "./support/desktop";

// Conflicts with outside edits, recovery after the storage engine dies, and the per-note edit lock across windows.

test("an outside edit that clashes with unsaved text gives the conflict choice and loses no text", async ({
  desktop: d,
}) => {
  const id1 = await newNote(d, "# Clash\nbase");
  await expect.poll(() => mdFiles(d.vault)).toEqual(["Clash.md"]);
  await expect.poll(() => readAll(d.vault)[0]).toContain("base");
  const file = join(d.vault, "Clash.md");
  await settled(d, id1);
  await editor(d.page).click();
  await d.page.keyboard.press("Control+End");
  // Typed but not yet saved (the save waits a moment) when the other program writes the file.
  await d.page.keyboard.type(" mine", { delay: 5 });
  writeFileSync(file, readFileSync(file, "utf8").replace("base", "their version"));
  await expect(d.page.getByTestId("banner-conflict")).toBeVisible({ timeout: 20_000 });
  // Nothing was overwritten on disk, nothing was dropped from the editor.
  expect(readFileSync(file, "utf8")).toContain("their version");
  expect(await edValue(d.page)).toContain("base mine");
  // Keep mine: my text is stored, the other version is kept as a new note.
  await d.page.getByTestId("conflict-keep-mine").click();
  await expect(d.page.getByTestId("banner-conflict")).toHaveCount(0);
  await expect
    .poll(() => readAll(d.vault).some((t) => t.includes("base mine")), { timeout: 20_000 })
    .toBe(true);
  await expect
    .poll(() => readAll(d.vault).some((t) => t.includes("their version")), { timeout: 20_000 })
    .toBe(true);
  expect(readAll(d.vault)).toHaveLength(2);
});

test("an outside edit that clashes: load the other version keeps my text as a new note", async ({
  desktop: d,
}) => {
  const id2 = await newNote(d, "# Clash2\nbase");
  await expect.poll(() => mdFiles(d.vault)).toEqual(["Clash2.md"]);
  await expect.poll(() => readAll(d.vault)[0]).toContain("base");
  const file = join(d.vault, "Clash2.md");
  await settled(d, id2);
  await editor(d.page).click();
  await d.page.keyboard.press("Control+End");
  await d.page.keyboard.type(" mine", { delay: 5 });
  writeFileSync(file, readFileSync(file, "utf8").replace("base", "theirs"));
  await expect(d.page.getByTestId("banner-conflict")).toBeVisible({ timeout: 20_000 });
  await d.page.getByTestId("conflict-load-theirs").click();
  await expect.poll(() => edValue(d.page)).toContain("theirs");
  await expect
    .poll(() => readAll(d.vault).some((t) => t.includes("base mine")), { timeout: 20_000 })
    .toBe(true);
  expect(readFileSync(file, "utf8")).toContain("theirs");
});

test("killing the storage engine shows a notice, then recovers and keeps the unsaved text", async ({
  desktop: d,
}) => {
  await newNote(d, "# Notice\nbefore");
  await expect.poll(() => readAll(d.vault)[0]).toContain("before");
  // Record every banner text that appears, because the notice is gone again once the engine is back.
  await d.page.evaluate(() => {
    const seen: string[] = [];
    (globalThis as unknown as { __seen: string[] }).__seen = seen;
    const scan = () => {
      for (const el of Array.from(document.querySelectorAll('[data-testid="desktop-banner"] p')))
        if (el.textContent && !seen.includes(el.textContent)) seen.push(el.textContent);
    };
    new MutationObserver(scan).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  });
  await editor(d.page).click();
  await d.page.keyboard.press("Control+End");
  await d.page.keyboard.type(" unsaved", { delay: 10 });
  await killSidecar(d.app);
  await d.page.keyboard.type(" more", { delay: 10 });
  await expect
    .poll(() => d.page.evaluate(() => (globalThis as unknown as { __seen: string[] }).__seen), {
      timeout: 30_000,
    })
    .toEqual([expect.stringContaining("storage engine stopped")]);
  await expect
    .poll(() => readAll(d.vault)[0], { timeout: 30_000 })
    .toContain("before unsaved more");
  await expect(d.page.getByTestId("desktop-banner")).toHaveCount(0, { timeout: 30_000 });
  expect(await edValue(d.page)).toContain("before unsaved more");
  // The unsaved text was restored into the same note, not saved as an extra copy.
  expect(readAll(d.vault)).toHaveLength(1);
  expect(mdFiles(d.vault)).toHaveLength(1);
});

test("two windows: the second takes over editing and the first window's unsaved text is kept", async ({
  desktop: d,
}) => {
  await newNote(d, "# Shared lock\nalpha");
  await expect.poll(() => readAll(d.vault)[0]).toContain("alpha");
  const opened = d.app.waitForEvent("window");
  await d.page.getByRole("menuitem", { name: "Window", exact: true }).click();
  await d.page.getByRole("menuitem", { name: "Open note in new window" }).click();
  const second = await opened;
  await expect(second.getByTestId("note-window")).toHaveAttribute("data-state", "ready", {
    timeout: 30_000,
  });
  // The note window holds the lock; the main window shows the note read-only with a way to take it back.
  await expect(d.page.getByTestId("banner-other-window")).toBeVisible({ timeout: 20_000 });
  await expect(editor(d.page)).toHaveAttribute("contenteditable", "false");
  // The note window types something that is not saved yet, then the main window takes over.
  const secondEditor = second.locator(".editor-host .cm-content");
  await expect(secondEditor).toHaveAttribute("contenteditable", "true");
  await secondEditor.click();
  await second.keyboard.press("Control+End");
  await second.keyboard.type(" from second", { delay: 10 });
  await d.page.getByTestId("banner-take-over").click();
  await expect(editor(d.page)).toHaveAttribute("contenteditable", "true", { timeout: 20_000 });
  await expect.poll(() => edValue(d.page), { timeout: 20_000 }).toContain("alpha from second");
  // The note window is read-only now and still shows its text.
  await expect(secondEditor).toHaveAttribute("contenteditable", "false", { timeout: 20_000 });
  await expect(secondEditor).toContainText("alpha from second");
  // Typing in the main window is stored.
  await editor(d.page).click();
  await d.page.keyboard.press("Control+End");
  await d.page.keyboard.type(" and main", { delay: 10 });
  await expect
    .poll(() => readAll(d.vault)[0], { timeout: 20_000 })
    .toContain("alpha from second and main");
  expect(readAll(d.vault)).toHaveLength(1);
});
