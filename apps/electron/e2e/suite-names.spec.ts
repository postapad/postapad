import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, mdFiles, newNote, test } from "./support/desktop";

// Korean file and folder names through the UI of the desktop app: create, rename and move, checked on disk.

const topDirs = (vault: string): string[] =>
  readdirSync(vault, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort();

test("a Korean note title renames the file to the new Korean name", async ({ desktop: d }) => {
  const id = await newNote(d, "# 첫 제목\n본문");
  await expect.poll(() => mdFiles(d.vault)).toEqual(["첫 제목.md"]);
  await d.hook((h, a) => h.setBody(a.id, "# 바뀐 제목\n본문"), { id });
  await expect.poll(() => mdFiles(d.vault)).toEqual(["바뀐 제목.md"]);
  await expect(d.page.getByTestId("note-title")).toHaveText("바뀐 제목");
});

test("a Korean folder: create, rename and move keep the note inside it", async ({ desktop: d }) => {
  const rows = d.page.getByTestId("group-row");
  // Create the folder from the sidebar.
  await d.page.getByTestId("group-new").click();
  await d.page.getByTestId("group-name-input").fill("프로젝트");
  await d.page.keyboard.press("Enter");
  await expect(d.page.locator('[data-path="프로젝트"]')).toBeVisible();
  expect(topDirs(d.vault)).toEqual(["프로젝트"]);
  // A note made in it is a Korean file in the Korean folder.
  await d.hook((h) => h.createInGroup("프로젝트", "회의록"));
  await expect.poll(() => existsSync(join(d.vault, "프로젝트", "회의록.md"))).toBe(true);

  // Rename the folder (F2 on the focused row).
  await d.page.locator('[data-path="프로젝트"]').focus();
  await d.page.keyboard.press("F2");
  await d.page.getByTestId("group-name-input").fill("계획");
  await d.page.keyboard.press("Enter");
  await expect.poll(() => topDirs(d.vault)).toEqual(["계획"]);
  expect(existsSync(join(d.vault, "계획", "회의록.md"))).toBe(true);
  await expect(d.page.getByTestId("note-title")).toHaveText(["회의록"]);

  // Move the folder into another Korean folder.
  await d.page.getByTestId("group-new").click();
  await d.page.getByTestId("group-name-input").fill("보관함");
  await d.page.keyboard.press("Enter");
  await expect.poll(() => topDirs(d.vault)).toEqual(["계획", "보관함"]);
  await d.page.locator('[data-path="계획"]').focus();
  await d.page.keyboard.press("Shift+F10");
  await d.page.getByTestId("group-move").click();
  await d.page.getByTestId("group-target").selectOption("보관함");
  await d.page.getByTestId("group-move-dialog-confirm").click();
  await expect.poll(() => existsSync(join(d.vault, "보관함", "계획", "회의록.md"))).toBe(true);
  expect(topDirs(d.vault)).toEqual(["보관함"]);
  await expect(rows.first()).toBeVisible();
  await expect(d.page.getByTestId("note-title")).toHaveText(["회의록"]);
});

test("moving a Korean note into a Korean folder moves its file", async ({ desktop: d }) => {
  await d.hook((h) => h.createInGroup("", "이동할 노트"));
  await d.hook((h) => h.createInGroup("자료", "다른 노트"));
  await expect.poll(() => existsSync(join(d.vault, "자료", "다른 노트.md"))).toBe(true);
  const row = d.page.getByTestId("note-row").filter({ hasText: "이동할 노트" });
  await row.hover();
  await row.getByTestId("note-move").click();
  await d.page.getByTestId("group-target").selectOption("자료");
  await d.page.getByTestId("move-note-dialog-confirm").click();
  await expect.poll(() => existsSync(join(d.vault, "자료", "이동할 노트.md"))).toBe(true);
  expect(mdFiles(d.vault)).toEqual([]);
});
