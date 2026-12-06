import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  edSelect,
  newNote,
  edValue,
  editor,
  expect,
  mdFiles,
  readAll,
  test,
  type Desktop,
} from "./support/desktop";

// What is on disk is exactly what the user wrote: line endings, a byte-order mark, Korean text and trailing spaces
// survive being opened, edited a little and saved by the desktop app.

const ID = "01JFD0000000000000000000C3";
const head = (extra = "") =>
  `---\nid: ${ID}\ncreated: 2026-12-05T10:00:00+09:00\nupdated: 2026-12-05T10:00:00+09:00\n${extra}postapad: 1\n---\n`;

async function appendTyped(d: Desktop, s: string) {
  await editor(d.page).click();
  await d.page.keyboard.press("Control+End");
  await d.page.keyboard.type(s, { delay: 20 });
}

test("a note typed with Korean text and trailing spaces is stored byte for byte", async ({
  desktop: d,
}) => {
  const body = "# 줄 끝 공백  \n한글 본문   \n\n\n마지막 줄  ";
  await newNote(d, body);
  await expect.poll(() => mdFiles(d.vault).length).toBe(1);
  await expect
    .poll(() => readFileSync(join(d.vault, mdFiles(d.vault)[0]!), "utf8").endsWith(body), {
      timeout: 15_000,
    })
    .toBe(true);
  const bytes = readFileSync(join(d.vault, mdFiles(d.vault)[0]!));
  // No byte-order mark and no carriage returns appear that the user did not type.
  expect(bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false);
  expect(bytes.includes(0x0d)).toBe(false);
  expect(
    Buffer.from(body, "utf8").equals(bytes.subarray(bytes.length - Buffer.byteLength(body))),
  ).toBe(true);
});

test("a CRLF file edited in the app keeps every other byte", async ({ desktop: d }) => {
  const bodyText = "# CRLF 노트\r\n한글 줄  \r\n끝  ";
  const file = join(d.vault, "crlf.md");
  const original = head().replace(/\n/g, "\r\n") + bodyText;
  writeFileSync(file, original);
  await expect(d.page.getByTestId("note-title")).toHaveText(["CRLF 노트"]);
  await d.page.getByTestId("note-row").first().click();
  await expect(editor(d.page)).toContainText("한글 줄");
  await appendTyped(d, "!");
  await expect.poll(() => readFileSync(file, "utf8"), { timeout: 15_000 }).toContain("끝  !");
  const after = readFileSync(file, "utf8");
  const bodyAfter = after.slice(after.indexOf("# CRLF"));
  expect(bodyAfter).toBe(bodyText + "!");
  expect(mdFiles(d.vault)).toEqual(["crlf.md"]);
});

test("an LF file with a byte-order mark keeps the mark and the other bytes", async ({
  desktop: d,
}) => {
  const bodyText = "# BOM 노트\n한글 줄  \n끝  ";
  const file = join(d.vault, "bom.md");
  writeFileSync(file, "﻿" + head() + bodyText);
  await expect(d.page.getByTestId("note-title")).toHaveText(["BOM 노트"]);
  await d.page.getByTestId("note-row").first().click();
  await expect(editor(d.page)).toContainText("한글 줄");
  expect(await edValue(d.page)).toBe(bodyText);
  await edSelect(d.page, bodyText.length);
  await appendTyped(d, "!");
  await expect.poll(() => readFileSync(file, "utf8"), { timeout: 15_000 }).toContain("끝  !");
  const bytes = readFileSync(file);
  expect(bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);
  const after = bytes.toString("utf8");
  expect(after.slice(after.indexOf("# BOM"))).toBe(bodyText + "!");
  expect(mdFiles(d.vault)).toEqual(["bom.md"]);
});

test("a file that is only read, never edited, is not rewritten", async ({ desktop: d }) => {
  const file = join(d.vault, "untouched.md");
  const original = "﻿" + head("labels: [a]\n").replace(/\n/g, "\r\n") + "# 그대로\r\n본문  \r\n";
  writeFileSync(file, original);
  await expect(d.page.getByTestId("note-title")).toHaveText(["그대로"]);
  await d.page.getByTestId("note-row").first().click();
  await expect(editor(d.page)).toContainText("본문");
  // Make the app flush anything pending, then wait for a later write (a second note) to reach the disk: the save
  // queue has then run past the opened note, so a rewrite of it would already have happened.
  const mtime = statSync(file).mtimeMs;
  await d.page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await newNote(d, "# Probe\nlater write");
  await expect.poll(() => mdFiles(d.vault).includes("Probe.md")).toBe(true);
  await expect.poll(() => readAll(d.vault).some((t) => t.includes("later write"))).toBe(true);
  expect(readFileSync(file).equals(Buffer.from(original, "utf8"))).toBe(true);
  expect(statSync(file).mtimeMs).toBe(mtime);
});
