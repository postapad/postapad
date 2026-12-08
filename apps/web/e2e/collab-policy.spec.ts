import type { CDPSession, Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Session policy in a live note, over the in-page memory link: the peer is the owner and the hub's policy side.
// Block and view mode make this editor read-only with a notice; exclusive mode lets it ask the editor for a turn
// (accept and decline); a policy flip during a Korean composition waits until the composition ends.

interface PolicyHook {
  start(o?: { mode?: string; editor?: "peer" | "me"; owner?: boolean }): Promise<void>;
  peerSetMode(mode: string): void;
  peerBlock(blocked: boolean): void;
  peerAnswer(accept: boolean): void;
  peerAsk(): void;
  hub(): { mode: string; blocked: boolean; editor: string | null };
  peerInbox(): number;
  stop(): void;
}
interface CollabHook {
  start(): Promise<void>;
  stop(): void;
}
interface EditorHook {
  getValue(): string;
  setValue(text: string): void;
  setSelection(from: number, to?: number): void;
}
type W = Record<string, unknown> & {
  __postapadEditor: EditorHook;
  __postapadCollab: CollabHook;
  __postapadPolicy: PolicyHook;
};

const policy = <T>(page: Page, fn: (p: PolicyHook) => T | Promise<T>) =>
  page.evaluate(`(${fn.toString()})(window.__postapadPolicy)`) as Promise<T>;
const content = (page: Page) => page.locator(".editor-host .cm-content");
const TEXT = "alpha beta\n";

async function begin(page: Page, o?: Parameters<PolicyHook["start"]>[0]) {
  await page.evaluate(() => (window as unknown as W).__postapadCollab.start());
  await page.evaluate((x) => (window as unknown as W).__postapadPolicy.start(x), o);
}

test.beforeEach(async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "IME events are driven through the Chromium protocol");
  await page.addInitScript(() => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
  });
  await page.goto("/");
  await expect(content(page)).toBeVisible();
  await page.waitForFunction(() => "__postapadPolicy" in window);
  await page.getByTestId("new-note").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await page.evaluate((t) => (window as unknown as W).__postapadEditor.setValue(t), TEXT);
});

test("blocking edits makes the guest read-only with a notice, unblocking restores it", async ({
  page,
}) => {
  await begin(page);
  await expect(page.getByTestId("banner-policy-readonly")).toHaveCount(0);
  await policy(page, (p) => p.peerBlock(true));
  await expect(content(page)).toHaveAttribute("contenteditable", "false");
  await expect(page.getByTestId("banner-policy-readonly")).toContainText("owner");
  await policy(page, (p) => p.peerBlock(false));
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await expect(page.getByTestId("banner-policy-readonly")).toHaveCount(0);
});

test("view mode is read-only and offers no handover", async ({ page }) => {
  await begin(page, { mode: "view" });
  await expect(content(page)).toHaveAttribute("contenteditable", "false");
  await expect(page.getByTestId("banner-policy-readonly")).toBeVisible();
  await expect(page.getByTestId("policy-ask")).toHaveCount(0);
});

test("exclusive: ask the editor, accepted hands over editing", async ({ page }) => {
  await begin(page, { mode: "exclusive", editor: "peer" });
  await expect(content(page)).toHaveAttribute("contenteditable", "false");
  await expect(page.getByTestId("banner-policy-readonly")).toContainText("Peer");
  await page.getByTestId("policy-ask").click();
  await expect(page.getByTestId("policy-waiting")).toBeVisible();
  await expect.poll(() => policy(page, (p) => p.peerInbox())).toBe(1);
  // Still waiting: nothing is granted by time passing.
  await expect(content(page)).toHaveAttribute("contenteditable", "false");
  await policy(page, (p) => p.peerAnswer(true));
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  expect((await policy(page, (p) => p.hub())).editor).toBe("dev-me");
});

test("exclusive: a decline keeps it read-only and shows a notice", async ({ page }) => {
  await begin(page, { mode: "exclusive", editor: "peer" });
  await page.getByTestId("policy-ask").click();
  await policy(page, (p) => p.peerAnswer(false));
  await expect(page.getByTestId("banner-policy-answer")).toBeVisible();
  await expect(content(page)).toHaveAttribute("contenteditable", "false");
  await page.getByTestId("policy-answer-dismiss").click();
  await expect(page.getByTestId("banner-policy-answer")).toHaveCount(0);
  await expect(page.getByTestId("policy-ask")).toBeVisible();
});

test("exclusive: the editor can accept or decline the peer's ask", async ({ page }) => {
  await begin(page, { mode: "exclusive", editor: "me" });
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await policy(page, (p) => p.peerAsk());
  await expect(page.getByTestId("banner-policy-ask")).toContainText("Peer");
  await page.getByTestId("policy-decline").click();
  await expect(page.getByTestId("banner-policy-ask")).toHaveCount(0);
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await policy(page, (p) => p.peerAsk());
  await page.getByTestId("policy-accept").click();
  await expect(content(page)).toHaveAttribute("contenteditable", "false");
  expect((await policy(page, (p) => p.hub())).editor).toBe("dev-peer");
});

test("a block during a Korean composition waits for the composition; the syllable survives once", async ({
  page,
}) => {
  await begin(page);
  const cdp: CDPSession = await page.context().newCDPSession(page);
  await content(page).click();
  await page.evaluate(() => (window as unknown as W).__postapadEditor.setSelection(5));
  const set = (text: string) =>
    cdp.send("Input.imeSetComposition", {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  await set("ㅎ");
  await set("하");
  await policy(page, (p) => p.peerBlock(true));
  // The notice is shown at once; the editor itself stays editable until the composition ends.
  await expect(page.getByTestId("banner-policy-readonly")).toBeVisible();
  await expect(content(page)).toHaveAttribute("contenteditable", "true");
  await set("한");
  await cdp.send("Input.insertText", { text: "한" });
  await expect(content(page)).toHaveAttribute("contenteditable", "false");
  const body = await page.evaluate(() => (window as unknown as W).__postapadEditor.getValue());
  expect(body.split("한").length - 1).toBe(1);
  expect(body).not.toContain("ㅎ");
});
