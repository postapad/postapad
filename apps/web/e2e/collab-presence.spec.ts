import type { CDPSession, Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Presence in a live note: the other participant (in-page peer over a memory link, test hook) shows as a caret with
// a name flag and a tinted selection in its author colour; while it composes with an IME its caret is hidden; while
// this user composes (Chromium protocol events) the editor's decorations stay as they were, the composition is not
// disturbed, and the peer sees this user as typing.

interface Peek {
  name: string;
  anchor: number | null;
  head: number | null;
  typing: boolean;
}
interface CollabHook {
  presenceStart(): Promise<void>;
  peerSelect(from: number, to?: number): void;
  peerTyping(typing: boolean): void;
  peerSeesMe(): Peek | null;
  participants(): { name: string; slot: number; typing: boolean; self: boolean }[];
  pending(): number;
  stop(): void;
}
interface EditorHook {
  getValue(): string;
  setValue(text: string): void;
  setSelection(from: number, to?: number): void;
}
type W = Record<string, unknown> & { __postapadEditor: EditorHook; __postapadCollab: CollabHook };

const collab = <T>(page: Page, fn: (c: CollabHook) => T | Promise<T>) =>
  page.evaluate(`(${fn.toString()})(window.__postapadCollab)`) as Promise<T>;
const content = (page: Page) => page.locator(".editor-host .cm-content");
const carets = (page: Page) => page.locator(".editor-host .cm-remote-caret");
const sels = (page: Page) => page.locator(".editor-host .cm-remote-sel");

const TEXT = "alpha beta gamma\n한글 줄\nlast line\n";

test.beforeEach(async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "IME events are driven through the Chromium protocol");
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await expect(content(page)).toBeVisible();
  await page.waitForFunction(() => "__postapadEditor" in window && "__postapadCollab" in window);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await page.evaluate((t) => (window as unknown as W).__postapadEditor.setValue(t), TEXT);
  await collab(page, (c) => c.presenceStart());
});

test("the peer's caret and selection show in its author colour, with its name on hover", async ({
  page,
}) => {
  await collab(page, (c) => c.peerSelect(6, 10));
  await expect(carets(page)).toHaveCount(1);
  await expect(sels(page)).toHaveCount(1);
  await expect(sels(page)).toHaveText("beta");
  await expect(carets(page)).toHaveClass(/author-2/);
  await expect(carets(page).locator(".cm-remote-flag")).toHaveText("Peer");
  await expect(carets(page).locator(".cm-remote-flag")).toBeHidden();
  await carets(page).hover();
  await expect(carets(page).locator(".cm-remote-flag")).toBeVisible();
  // The remote caret is not the local one: the local selection is untouched.
  expect(await page.evaluate(() => (window as unknown as W).__postapadEditor.getValue())).toBe(
    TEXT,
  );
  const people = await collab(page, (c) => c.participants());
  expect(people.map((p) => [p.name, p.self])).toEqual([
    ["Me", true],
    ["Peer", false],
  ]);
  expect(people[0]!.slot).not.toBe(people[1]!.slot);
});

test("the peer's caret is hidden while the peer composes", async ({ page }) => {
  await collab(page, (c) => c.peerSelect(3));
  await expect(carets(page)).toHaveCount(1);
  await collab(page, (c) => c.peerTyping(true));
  await expect(carets(page)).toHaveCount(0);
  await collab(page, (c) => c.peerTyping(false));
  await expect(carets(page)).toHaveCount(1);
});

test("the peer sees this user's caret", async ({ page }) => {
  await content(page).click();
  await page.evaluate(() => (window as unknown as W).__postapadEditor.setSelection(8));
  await expect.poll(() => collab(page, (c) => c.peerSeesMe()?.head)).toBe(8);
  expect((await collab(page, (c) => c.peerSeesMe()))?.name).toBe("Me");
});

const setComposition = (cdp: CDPSession, text: string) =>
  cdp.send("Input.imeSetComposition", {
    text,
    selectionStart: text.length,
    selectionEnd: text.length,
  });

test("while this user composes, the peer's caret does not move the editor and the syllable survives", async ({
  page,
}) => {
  await collab(page, (c) => c.peerSelect(3));
  await expect(carets(page)).toHaveCount(1);
  const cdp = await page.context().newCDPSession(page);
  await content(page).click();
  await page.evaluate(() => (window as unknown as W).__postapadEditor.setSelection(5));
  await setComposition(cdp, "ㅎ");
  await setComposition(cdp, "하");
  await expect.poll(() => collab(page, (c) => c.peerSeesMe()?.typing)).toBe(true);
  const before = await carets(page).evaluateAll((els) =>
    els.map((e) => e.getBoundingClientRect().left),
  );
  // The peer moves and selects while the composition is open: nothing changes in the editor yet.
  await collab(page, (c) => c.peerSelect(0, 5));
  await setComposition(cdp, "한");
  expect(await sels(page).count()).toBe(0);
  expect(
    await carets(page).evaluateAll((els) => els.map((e) => e.getBoundingClientRect().left)),
  ).toEqual(before);
  await cdp.send("Input.insertText", { text: "한" });
  // After it ends: the peer's new selection shows, the text holds the syllable once, the peer sees no typing.
  await expect(sels(page)).toHaveCount(1);
  await expect.poll(() => collab(page, (c) => c.peerSeesMe()?.typing)).toBe(false);
  const v = await page.evaluate(() => (window as unknown as W).__postapadEditor.getValue());
  expect(v.split("한").length - 1).toBe(2); // "한글 줄" already had one
  expect(await collab(page, (c) => c.pending())).toBe(0);
});
