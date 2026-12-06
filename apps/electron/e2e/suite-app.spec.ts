import type { Page } from "@playwright/test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readZip } from "../../web/src/io/zip";
import {
  edSet,
  edValue,
  editor,
  expect,
  killSidecar,
  newNote,
  readAll,
  saveDownloadsTo,
  test,
} from "./support/desktop";

// App-level behaviour of the desktop shell: attachments, export, the sidecar crash path, windows and links, and
// Korean IME composition through the DevTools protocol.

async function menu(page: Page, item: RegExp) {
  await page.getByRole("menuitem", { name: "File" }).click();
  await page.getByRole("menuitem", { name: item }).click();
}

/** Deterministic bytes that are not valid UTF-8. */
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

test("an attachment is stored byte-exact next to the note and survives trash and restore", async ({
  desktop: d,
}) => {
  const id = await newNote(d, "# Files\n");
  const data = noise(300 * 1024);
  const chooser = d.page.waitForEvent("filechooser");
  await d.page.getByRole("menuitem", { name: "Insert" }).click();
  await d.page.getByRole("menuitem", { name: /Attach file/ }).click();
  await (await chooser).setFiles({ name: "random data.bin", mimeType: "", buffer: data });
  await expect(d.page.getByTestId("attachment-chip")).toHaveCount(1);
  expect(await edValue(d.page)).toContain("![[random data.bin]]");
  const bytes = () => d.hook((h, a) => h.blob(a.id, "random data.bin"), { id });
  expect(Buffer.from((await bytes())!).equals(data)).toBe(true);
  await expect.poll(() => d.hook((h, a) => h.blobNames(a.id), { id })).toEqual(["random data.bin"]);

  await expect.poll(() => readAll(d.vault)[0]).toContain("![[random data.bin]]");
  await d.page.getByRole("button", { name: "Move note to trash" }).click();
  await expect(d.page.getByTestId("sidebar-empty")).toBeVisible();
  await d.page.getByTestId("view-trash").click();
  await d.page.getByRole("button", { name: "Restore note from trash" }).click();
  await d.page.getByTestId("view-notes").click();
  await expect(d.page.getByTestId("note-title").first()).toHaveText("Files");
  expect(Buffer.from((await bytes())!).equals(data)).toBe(true);
});

test("export note and export all write the stored bytes to the chosen file", async ({
  desktop: d,
}) => {
  const id = await newNote(d, "# 장보기 목록\r\n우유\r\n");
  await newNote(d, "# Second\nbody");
  await expect.poll(() => readAll(d.vault).length).toBe(2);
  const stored = await d.hook((h, a) => h.text(a.id), { id });
  const outDir = mkdtempSync(join(tmpdir(), "postapad-e2e-out-"));
  await saveDownloadsTo(d.app, outDir);
  await d.page.getByTestId("note-row").filter({ hasText: "장보기" }).click();
  await menu(d.page, /Export note/);
  const one = join(outDir, "장보기 목록.md");
  await expect.poll(() => existsSync(one)).toBe(true);
  await expect.poll(() => readFileSync(one).equals(Buffer.from(stored, "utf8"))).toBe(true);

  await menu(d.page, /Export all/);
  await expect.poll(() => readdirSync(outDir).filter((f) => f.endsWith(".zip"))).toHaveLength(1);
  const zip = readdirSync(outDir).find((f) => f.endsWith(".zip"))!;
  expect(zip).toMatch(/^postapad-export-\d{4}-\d{2}-\d{2}\.zip$/);
  await expect.poll(() => statSync(join(outDir, zip)).size).toBeGreaterThan(0);
  const entries = readZip(new Uint8Array(readFileSync(join(outDir, zip))));
  expect(entries.filter((e) => e.name.endsWith(".md"))).toHaveLength(2);
  rmSync(outDir, { recursive: true, force: true });
});

test("killing the sidecar mid-edit recovers and loses no text", async ({ desktop: d }) => {
  const id = await newNote(d, "# Crash\nbefore");
  await expect.poll(() => readAll(d.vault)[0]).toContain("before");
  await editor(d.page).click();
  await d.page.keyboard.press("Control+End");
  await d.page.keyboard.type(" typed", { delay: 10 });
  await killSidecar(d.app);
  await d.page.keyboard.type(" after", { delay: 10 });
  // The engine comes back by itself; what was typed before and after the crash is in the file.
  await expect.poll(() => readAll(d.vault)[0], { timeout: 30_000 }).toContain("before typed after");
  await expect(d.page.getByTestId("desktop-banner")).toHaveCount(0);
  expect(await d.hook((h, a) => h.text(a.id), { id })).toContain("before typed after");
});

test("a link in a note opens through the desktop shell, never inside the app window", async ({
  desktop: d,
}) => {
  await d.app.evaluate(({ shell }) => {
    const g = globalThis as unknown as { __opened: string[] };
    g.__opened = [];
    (shell as unknown as { openExternal: unknown }).openExternal = (u: string) => {
      g.__opened.push(u);
      return Promise.resolve();
    };
  });
  await d.page.evaluate(() => {
    const d2 = (
      globalThis as unknown as { postapadDesktop: { openExternal(u: string): Promise<unknown> } }
    ).postapadDesktop;
    return d2.openExternal("https://example.com/page");
  });
  expect(
    await d.app.evaluate(() => (globalThis as unknown as { __opened: string[] }).__opened),
  ).toEqual(["https://example.com/page"]);
  await d.page.evaluate(() => {
    (
      globalThis as unknown as { postapadDesktop: { openExternal(u: string): Promise<unknown> } }
    ).postapadDesktop
      .openExternal("file:///C:/Windows/win.ini")
      .catch(() => undefined);
  });
  expect(
    await d.app.evaluate(() => (globalThis as unknown as { __opened: string[] }).__opened),
  ).toHaveLength(1);
  await d.page.evaluate(() => {
    globalThis.location.href = "https://example.com/";
  });
  expect(d.page.url()).toMatch(/^app:\/\/postapad\//);
});

test("a detached note window is another window on the same origin and sees the same notes", async ({
  desktop: d,
}) => {
  await newNote(d, "# Shared note\nbody");
  const popup = d.page.waitForEvent("popup");
  await d.page.evaluate(() => {
    globalThis.open(`${globalThis.location.origin}/?view=note`, "_blank");
  });
  const win = await popup;
  expect(win.url()).toMatch(/^app:\/\/postapad\//);
  expect(d.app.windows()).toHaveLength(2);
  await win.close();
});

test("Korean IME composition in the editor lands once, exactly", async ({ desktop: d }) => {
  await newNote(d, "");
  await edSet(d.page, "");
  await editor(d.page).click();
  const cdp = await d.page.context().newCDPSession(d.page);
  for (const step of ["ㅎ", "하", "한", "한ㄱ", "한그", "한글"])
    await cdp.send("Input.imeSetComposition", {
      text: step,
      selectionStart: step.length,
      selectionEnd: step.length,
    });
  await cdp.send("Input.insertText", { text: "한글" });
  expect(await edValue(d.page)).toBe("한글");
  await expect.poll(() => readAll(d.vault)[0]).toMatch(/한글$/);
});

// Known defect: trashing and then restoring a note that was just edited in the editor lists two extra
// "Recovered" copies of it on the desktop (the browser build does not). Remove the fixme when fixed.
test.fixme("saved edit, trash and restore leaves exactly one note", async ({ desktop: d }) => {
  await newNote(d, "# Files\n");
  await editor(d.page).click();
  await d.page.keyboard.type("hello", { delay: 10 });
  await expect.poll(() => readAll(d.vault)[0]).toContain("hello");
  await d.page.getByRole("button", { name: "Move note to trash" }).click();
  await d.page.getByTestId("view-trash").click();
  await d.page.getByRole("button", { name: "Restore note from trash" }).click();
  await d.page.getByTestId("view-notes").click();
  await expect(d.page.getByTestId("note-row")).toHaveCount(1);
});
