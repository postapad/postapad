// AI chat in the panel's own window and on a phone-sized screen (Chromium only).
import { expect, stampsOff, test } from "./fixtures";
import {
  aiMessages,
  bootChat,
  fakeProvider,
  seedAi,
  userMessages,
  type Fake,
} from "./ai-chat-helpers";

let fake: Fake;

test.beforeEach(async ({ context, page, browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
  fake = await fakeProvider(context);
  await stampsOff(page);
});

test("the panel window lists chats, sends, streams, stops and saves; it resyncs after the main window reloads", async ({
  page,
}) => {
  await seedAi(page, {}, { aiPanelTab: "chat" });
  await bootChat(page);
  await page.keyboard.press("Control+Shift+L");
  await expect(page.getByTestId("chat-input")).toBeVisible();
  const popup = page.waitForEvent("popup");
  await page.getByTestId("ai-move").click();
  await page.getByTestId("ai-move-window").click();
  const w = await popup;
  await expect(w.getByTestId("ai-window")).toHaveAttribute("data-state", "live");
  await expect(w.getByTestId("chat-input")).toBeVisible();
  await w.getByTestId("chat-input").fill("from the window");
  await w.keyboard.press("Enter");
  await expect(aiMessages(w)).toHaveCount(1);
  await expect(aiMessages(w).getByTestId("chat-msg-text")).toHaveText("Hello world");
  // stop works from the window
  fake.hold = true;
  await w.getByTestId("chat-input").fill("hold on");
  await w.keyboard.press("Enter");
  await expect(w.getByTestId("chat-stop")).toBeVisible();
  await w.getByTestId("chat-stop").click();
  await expect(aiMessages(w).last()).toHaveAttribute("data-state", "stopped");
  fake.hold = false;
  // save as a note from the window
  await w.getByTestId("chat-menu").click();
  await w.getByTestId("chat-save").click();
  await expect(w.getByTestId("chat-save-preview")).toContainText("from the window");
  await w.getByTestId("chat-save-go").click();
  await expect(w.getByTestId("chat-save-dialog")).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as { __postapadEditor: { getValue(): string } }
        ).__postapadEditor.getValue(),
      ),
    )
    .toContain("from the window");
  // the main window reloads: the window waits, then shows the chat intact
  await page.reload();
  await expect(w.getByTestId("ai-window")).toHaveAttribute("data-state", "live");
  await expect(userMessages(w)).toHaveCount(2);
});

test("on a phone the list and one chat are separate screens, the composer stays visible and nothing scrolls sideways", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seedAi(page, {}, { aiPanelTab: "chat", sidebarVisible: false });
  await bootChat(page);
  await page.keyboard.press("Control+Shift+L");
  await expect(page.getByTestId("chat-list")).toBeVisible();
  await page.getByTestId("chat-new").click();
  await expect(page.getByTestId("chat-input")).toBeVisible();
  await page.getByTestId("chat-input").fill("hi phone");
  await page.getByTestId("chat-send").click();
  await expect(aiMessages(page)).toHaveCount(1);
  const box = await page.getByTestId("chat-composer").boundingBox();
  expect(box!.y + box!.height).toBeLessThanOrEqual(844);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  expect(overflow).toBe(false);
  await page.getByTestId("chat-back").click();
  await expect(page.getByTestId("chat-list")).toBeVisible();
  await expect(page.getByTestId("chat-list-item")).toHaveCount(1);
  await page.getByTestId("chat-list-item").click();
  await expect(userMessages(page)).toHaveCount(1);
});
