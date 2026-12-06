import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import {
  edSelect,
  edSet,
  edValue,
  editor,
  expect,
  mdFiles,
  newNote,
  noteText,
  readAll,
  test,
} from "./support/desktop";

// Notes as files: create, edit, rename, groups, trash and restore, the list, search and labels, all driven through the
// UI of the desktop app and checked on disk.

test("create and edit: the file holds exactly the typed text, a Korean title is a Korean file name", async ({
  desktop: d,
}) => {
  await d.page.getByTestId("new-note").click();
  await expect(editor(d.page)).toHaveAttribute("contenteditable", "true");
  await editor(d.page).click();
  await d.page.keyboard.type("# 한글 제목 Hello\n둘째 줄", { delay: 15 });
  await expect.poll(() => readAll(d.vault)).toEqual([expect.stringContaining("둘째 줄")]);
  expect(mdFiles(d.vault)).toHaveLength(1);
  expect(mdFiles(d.vault)[0]).toMatch(/^한글 제목 Hello/);
  expect(await edValue(d.page)).toBe("# 한글 제목 Hello\n둘째 줄");
  await expect(d.page.getByTestId("note-title")).toHaveText("한글 제목 Hello");
  // The body is on disk after the frontmatter, byte for byte.
  expect(readAll(d.vault)[0]!.endsWith("# 한글 제목 Hello\n둘째 줄")).toBe(true);
});

test("changing the title renames the file and keeps the note", async ({ desktop: d }) => {
  const id = await newNote(d, "# First\nbody");
  await expect.poll(() => mdFiles(d.vault)).toEqual(["First.md"]);
  await d.hook((h, a) => h.setBody(a.id, "# Second\nbody"), { id });
  await expect.poll(() => mdFiles(d.vault)).toEqual(["Second.md"]);
  await expect(d.page.getByTestId("note-title")).toHaveText("Second");
});

test("groups are folders; a note made in a group lives in it", async ({ desktop: d }) => {
  await d.hook((h) => h.createInGroup("alpha/inner", "Two"));
  await d.hook((h) => h.createInGroup("alpha", "One"));
  await d.hook((h) => h.createInGroup("", "Loose"));
  await expect(d.page.getByTestId("note-row")).toHaveCount(3);
  expect(existsSync(join(d.vault, "alpha", "inner", "Two.md"))).toBe(true);
  expect(existsSync(join(d.vault, "alpha", "One.md"))).toBe(true);
  expect(existsSync(join(d.vault, "Loose.md"))).toBe(true);
  const alpha = d.page.locator('[data-path="alpha"]');
  await alpha.click();
  await expect(d.page.getByTestId("group-note")).toHaveCount(1);
  await alpha.dblclick();
  await expect(d.page.getByTestId("group-filter")).toContainText("alpha");
  await expect(d.page.getByTestId("note-row")).toHaveCount(2);
  await d.page.getByTestId("group-filter-clear").click();
  await expect(d.page.getByTestId("note-row")).toHaveCount(3);
});

test("trash moves the file out of the vault, restore brings it back to the same place", async ({
  desktop: d,
}) => {
  await d.hook((h) => h.createInGroup("alpha", "Keep"));
  await expect(d.page.getByTestId("note-row")).toHaveCount(1);
  const before = readFileSync(join(d.vault, "alpha", "Keep.md"), "utf8");
  await d.page.getByRole("button", { name: "Move note to trash" }).click();
  await expect(d.page.getByTestId("sidebar-empty")).toBeVisible();
  await expect(d.page.getByTestId("view-trash")).toContainText("1");
  expect(existsSync(join(d.vault, "alpha", "Keep.md"))).toBe(false);
  expect(readdirSync(join(d.vault, ".postapad", "trash", "notes"))).toHaveLength(1);
  await d.page.getByTestId("view-trash").click();
  await d.page.getByRole("button", { name: "Restore note from trash" }).click();
  await expect(d.page.getByTestId("sidebar-empty")).toContainText("Trash is empty");
  await d.page.getByTestId("view-notes").click();
  await expect(d.page.getByTestId("note-title")).toHaveText(["Keep"]);
  expect(readFileSync(join(d.vault, "alpha", "Keep.md"), "utf8")).toBe(before);
});

test("search finds English and Korean text, and a stale query leaves no rows", async ({
  desktop: d,
}) => {
  await newNote(d, "Groceries\nmilk and eggs");
  await newNote(d, "장보기\n우유와 계란");
  await newNote(d, "Work log\nreport");
  await expect.poll(() => d.hook((h) => h.indexed())).toBe(true);
  const search = d.page.getByTestId("note-search");
  await search.fill("EGGS");
  await expect(d.page.getByTestId("note-title")).toHaveText(["Groceries"]);
  await search.fill("계란");
  await expect(d.page.getByTestId("note-title")).toHaveText(["장보기"]);
  await search.fill("zzzz");
  await expect(d.page.getByTestId("sidebar-empty")).toContainText("No matching notes");
  await search.fill("");
  await expect(d.page.getByTestId("note-row")).toHaveCount(3);
});

test("labels and checkboxes edit the file as the editor shows it", async ({ desktop: d }) => {
  const id = await newNote(d, "");
  await edSet(d.page, "할 일 ");
  await editor(d.page).click();
  await d.page.keyboard.press("Control+End");
  await d.page.keyboard.press("Control+Shift+Digit1");
  expect(await edValue(d.page)).toBe("할 일 [중요]");
  await expect.poll(() => d.hook((h, a) => h.text(a.id), { id })).toContain("할 일 [중요]");

  await edSet(d.page, "- [ ] 우유\n- [ ] 계란\n");
  await edSelect(d.page, 99);
  const boxes = d.page.locator(".cm-md-task input");
  await expect(boxes).toHaveCount(2);
  await boxes.nth(1).click();
  // Checking an item also stamps the time it was resolved.
  const checked = /- \[ \] 우유\n- \[x\] 계란( ✅ [\d:T+-]+)?\n$/;
  expect(await edValue(d.page)).toMatch(checked);
  await expect.poll(() => checked.test(readAll(d.vault)[0]!)).toBe(true);
});

test("revisions: a snapshot and a restore bring back the older bytes", async ({ desktop: d }) => {
  const id = await newNote(d, "first version");
  await expect.poll(() => d.hook((h, a) => h.text(a.id), { id })).toContain("first version");
  const v1 = await d.hook((h, a) => h.text(a.id), { id });
  await d.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await d.page.getByTestId("menu-notes").click();
  await d.page.getByRole("menuitem", { name: "Note history..." }).click();
  const dialog = d.page.getByTestId("history-dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByTestId("history-snapshot").click();
  await expect(dialog.getByTestId("history-message")).toHaveText("Snapshot saved.");
  await dialog.getByTestId("history-close").click();
  await d.hook((h, a) => h.setBody(a.id, "second version"), { id });
  await expect.poll(() => readAll(d.vault)[0]).toContain("second version");
  await d.page.getByTestId("menu-notes").click();
  await d.page.getByRole("menuitem", { name: "Note history..." }).click();
  await dialog.getByTestId("history-rev-0").check();
  await dialog.getByTestId("history-restore").click();
  await expect(dialog.getByTestId("history-message")).toContainText("Restored.");
  expect(await d.hook((h, a) => h.text(a.id), { id })).toBe(v1);
  expect(readAll(d.vault)).toEqual([v1]);
  await dialog.getByTestId("history-close").click();
});

test("external edit, rename, move and delete show up live", async ({ desktop: d }) => {
  const A = "01JFD0000000000000000000A1";
  const B = "01JFD0000000000000000000B2";
  writeFileSync(join(d.vault, "Outside.md"), noteText(A, "# Outside\nhello"));
  await expect(d.page.getByTestId("note-title")).toHaveText(["Outside"]);
  // Edit in place.
  writeFileSync(join(d.vault, "Outside.md"), noteText(A, "# Outside edited\nhello"));
  await expect(d.page.getByTestId("note-title")).toHaveText(["Outside edited"]);
  // Rename the file: still one note.
  renameSync(join(d.vault, "Outside.md"), join(d.vault, "Renamed.md"));
  writeFileSync(join(d.vault, "Second.md"), noteText(B, "# Second\n"));
  await expect(d.page.getByTestId("note-row")).toHaveCount(2);
  // Move into a folder: a group appears.
  mkdirSync(join(d.vault, "box"));
  renameSync(join(d.vault, "Second.md"), join(d.vault, "box", "Second.md"));
  await expect(d.page.locator('[data-path="box"]')).toBeVisible();
  await expect(d.page.getByTestId("note-row")).toHaveCount(2);
  // Delete both.
  rmSync(join(d.vault, "Renamed.md"));
  rmSync(join(d.vault, "box", "Second.md"));
  await expect(d.page.getByTestId("sidebar-empty")).toBeVisible();
});

test("the open note follows an external edit and keeps what was typed after it", async ({
  desktop: d,
}) => {
  const id = await newNote(d, "# Shared\nline");
  await expect.poll(() => mdFiles(d.vault)).toEqual(["Shared.md"]);
  const file = join(d.vault, "Shared.md");
  writeFileSync(file, readFileSync(file, "utf8").replace("line", "line from outside"));
  await expect(editor(d.page)).toContainText("from outside");
  await editor(d.page).click();
  await d.page.keyboard.press("Control+End");
  await d.page.keyboard.type(" and more", { delay: 15 });
  await expect.poll(() => readAll(d.vault)[0]).toContain("line from outside and more");
  void id;
});

test("everything survives closing and reopening the app", async ({ desktop: d }) => {
  await newNote(d, "# Persist 영속\nbody");
  await d.hook((h) => h.createInGroup("g", "In group"));
  await expect.poll(() => readAll(d.vault).length).toBe(2);
  await expect(d.page.getByTestId("note-row")).toHaveCount(2);
  const files = readAll(d.vault);
  const again = await d.relaunch();
  await expect(again.page.getByTestId("note-row")).toHaveCount(2);
  await expect(again.page.getByTestId("note-title")).toHaveText(["In group", "Persist 영속"]);
  expect(readAll(d.vault)).toEqual(files);
});
