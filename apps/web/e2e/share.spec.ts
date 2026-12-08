import { expect, test } from "./fixtures";
import type { Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { openShareBundle, type ShareBundle } from "@postapad/core";
import { decryptShareBundle, inspectShareAge, isAgeFile } from "@postapad/core/share/age";

type Hook = {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
  text(id: string): Promise<string>;
  createInGroup(group: string, title: string): Promise<string>;
  putBlob(id: string, name: string, bytes: number[]): Promise<void>;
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
const storedText = (page: Page, id: string) =>
  page.evaluate(
    (i) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.text(i),
    id,
  );

async function openShare(page: Page) {
  await page.getByRole("menuitem", { name: "File" }).click();
  await page.getByRole("menuitem", { name: /Share notes/ }).click();
  await expect(page.getByTestId("share-dialog")).toBeVisible();
}
const dec = new TextDecoder();
const bundleOf = (bytes: Uint8Array): ShareBundle => {
  const opened = openShareBundle(bytes);
  expect(opened.status).toBe("ok");
  expect((opened as { kind: string }).kind).toBe("bundle");
  return opened as ShareBundle;
};

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
});

test("File: saves every note and attachment as a share bundle the core reader opens", async ({
  page,
}) => {
  const a = await newNote(page, "# Alpha\n[todo] first\n");
  const b = await newNote(page, "# Beta\nsecond\n");
  await page.evaluate(
    (i) =>
      (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.putBlob(
        i,
        "pic.bin",
        [1, 2, 3, 4],
      ),
    a,
  );
  const texts = { a: await storedText(page, a), b: await storedText(page, b) };
  await openShare(page);
  await page.getByTestId("share-scope-all").check();
  await expect(page.getByTestId("share-count-notes")).toHaveText("2 notes");
  await expect(page.getByTestId("share-count-attachments")).toHaveText("1 attachment");
  const [dl] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("share-dialog-confirm").click(),
  ]);
  expect(dl.suggestedFilename()).toMatch(/^postapad-share-\d{8}-\d{4}\.zip$/);
  const bundle = bundleOf(new Uint8Array(await readFile((await dl.path())!)));
  expect(bundle.notes.map((n) => n.verdict)).toEqual(["ok", "ok"]);
  expect(bundle.attachments.map((n) => n.verdict)).toEqual(["ok"]);
  expect(bundle.unlisted).toEqual([]);
  const byId = new Map(bundle.notes.map((n) => [n.id, dec.decode(n.data!)]));
  expect(byId.get(a)).toBe(texts.a);
  expect(byId.get(b)).toBe(texts.b);
  expect([...bundle.attachments[0]!.data!]).toEqual([1, 2, 3, 4]);
  await expect(page.getByTestId("share-saved")).toBeVisible();
  await page.getByTestId("share-dialog-confirm").click();
  await expect(page.getByTestId("share-dialog")).toBeHidden();
});

test("File: a single note without attachments is named after the note", async ({ page }) => {
  await newNote(page, "# 주간 회의\n내용\n");
  await openShare(page);
  await expect(page.getByTestId("share-scope-current")).toBeChecked();
  await expect(page.getByTestId("share-count-notes")).toHaveText("1 note");
  await page.getByTestId("share-attachments").uncheck();
  await expect(page.getByTestId("share-count-attachments")).toHaveCount(0);
  const [dl] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("share-dialog-confirm").click(),
  ]);
  // WebKit's Linux backend reports spaces in suggested names as underscores.
  expect(dl.suggestedFilename().replace(/_/g, " ")).toBe("주간 회의.zip");
  const bundle = bundleOf(new Uint8Array(await readFile((await dl.path())!)));
  expect(bundle.notes).toHaveLength(1);
  expect(bundle.attachments).toHaveLength(0);
});

test("a group scope shares the group and its subgroups only", async ({ page }) => {
  const inGroup = await hook(page, (h) => h.createInGroup("Work", "Plan"));
  const deep = await hook(page, (h) => h.createInGroup("Work/Q4", "Deep"));
  const outside = await hook(page, (h) => h.createInGroup("Home", "Chores"));
  await page.reload();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await openShare(page);
  await page.getByTestId("share-scope-group").check();
  await page.getByTestId("share-group").selectOption("Work");
  await expect(page.getByTestId("share-count-notes")).toHaveText("2 notes");
  const [dl] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("share-dialog-confirm").click(),
  ]);
  const bundle = bundleOf(new Uint8Array(await readFile((await dl.path())!)));
  const ids = bundle.notes.map((n) => n.id);
  expect(ids).toContain(inGroup);
  expect(ids).toContain(deep);
  expect(ids).not.toContain(outside);
  expect(bundle.notes.map((n) => n.path).sort()).toEqual(["Work/Plan.md", "Work/Q4/Deep.md"]);
});

test("Encrypted file: shows a generated passphrase and saves a file that decrypts with it", async ({
  page,
}) => {
  const id = await newNote(page, "# Secret plan\nonly for you\n");
  const stored = await storedText(page, id);
  await openShare(page);
  await page.getByTestId("share-output-encrypted").check();
  const field = page.getByTestId("share-passphrase");
  await expect(field).toHaveValue(/^[0-9a-hjkmnp-tv-z]{5}(-[0-9a-hjkmnp-tv-z]{5}){3}$/);
  const pass = await field.inputValue();
  // Another passphrase on request.
  await page.getByTestId("share-pass-new").click();
  await expect(field).not.toHaveValue(pass);
  const shown = await field.inputValue();
  const [dl] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("share-dialog-confirm").click(),
  ]);
  expect(dl.suggestedFilename().replace(/_/g, " ")).toBe("Secret plan.zip.age");
  const sealed = new Uint8Array(await readFile((await dl.path())!));
  expect(isAgeFile(sealed)).toBe(true);
  expect(inspectShareAge(sealed).kind).toBe("passphrase");
  await expect(decryptShareBundle(sealed, { passphrase: pass })).rejects.toMatchObject({
    code: "wrong-key",
  });
  const plain = await decryptShareBundle(sealed, { passphrase: shown });
  const bundle = bundleOf(plain);
  expect(bundle.notes.map((n) => n.verdict)).toEqual(["ok"]);
  expect(dec.decode(bundle.notes[0]!.data!)).toBe(stored);
  // The passphrase stays on screen after saving, so it can still be copied, and is gone once the dialog closes.
  await expect(page.getByTestId("share-passphrase")).toHaveValue(shown);
  await page.getByTestId("share-dialog-confirm").click();
  await expect(page.getByTestId("share-dialog")).toBeHidden();
  await openShare(page);
  await page.getByTestId("share-output-encrypted").check();
  await expect(page.getByTestId("share-passphrase")).not.toHaveValue(shown);
});

test("Encrypted file: the passphrase is never stored", async ({ page }) => {
  await newNote(page, "# Keep nothing\n");
  await openShare(page);
  await page.getByTestId("share-output-encrypted").check();
  // The passphrase is generated once the encryption code has loaded; read it only then (an empty value would
  // "match" every stored string below).
  await expect(page.getByTestId("share-passphrase")).not.toHaveValue("");
  const pass = await page.getByTestId("share-passphrase").inputValue();
  await page.getByTestId("share-pass-own").check();
  await page.getByTestId("share-passphrase-own").fill("my own long passphrase");
  await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("share-dialog-confirm").click(),
  ]);
  await expect(page.getByTestId("share-saved")).toBeVisible();
  const leaked = await page.evaluate(
    ([p1, p2]) => {
      const hay: string[] = [];
      for (const s of [localStorage, sessionStorage])
        for (let i = 0; i < s.length; i++) hay.push(s.key(i)!, s.getItem(s.key(i)!) ?? "");
      return hay.some((x) => x.includes(p1!) || x.includes(p2!));
    },
    [pass, "my own long passphrase"],
  );
  expect(leaked).toBe(false);
});

test("Encrypted file: your own passphrase must have at least 12 characters", async ({ page }) => {
  await newNote(page, "# Short key\n");
  await openShare(page);
  await page.getByTestId("share-output-encrypted").check();
  await page.getByTestId("share-pass-own").check();
  const own = page.getByTestId("share-passphrase-own");
  const save = page.getByTestId("share-dialog-confirm");
  await own.fill("short");
  await expect(save).toBeDisabled();
  await expect(page.getByTestId("share-pass-short")).toBeVisible();
  await expect(page.getByTestId("share-pass-count")).toHaveText("5 / 12");
  await own.fill("가나다라마바사아자차카"); // 11 code points
  await expect(save).toBeDisabled();
  await own.fill("가나다라마바사아자차카타");
  await expect(save).toBeEnabled();
  const [dl] = await Promise.all([page.waitForEvent("download"), save.click()]);
  const sealed = new Uint8Array(await readFile((await dl.path())!));
  const bundle = bundleOf(
    await decryptShareBundle(sealed, { passphrase: "가나다라마바사아자차카타" }),
  );
  expect(bundle.notes).toHaveLength(1);
});

test("the note menu opens the dialog for that note", async ({ page }) => {
  await newNote(page, "# One\n");
  await newNote(page, "# Two\n");
  const row = page.getByTestId("note-row").filter({ hasText: "One" });
  await row.click({ button: "right" });
  await page.getByTestId("note-menu-share").click();
  await expect(page.getByTestId("share-dialog")).toBeVisible();
  await expect(page.getByTestId("share-scope-current")).toBeChecked();
  await expect(page.getByTestId("share-count-notes")).toHaveText("1 note");
});
