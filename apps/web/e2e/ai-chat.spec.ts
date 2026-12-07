// AI chat in the AI panel (Chromium only). The provider is a fake HTTPS host answered by a context route: no real
// network. Covers sending and streaming, Stop, thinking, attaching a note, persistence, history, the length notice,
// insert into a note, saving a chat as a note, keeping the key out of everything stored, deleted chats and two tabs.
import type { Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";
import {
  SECRET,
  aiMessages,
  bootChat,
  dump,
  fakeProvider,
  openChatTab,
  releaseHeld,
  seedAi,
  sendChat,
  userMessages,
  type ChatHook,
  type Fake,
} from "./ai-chat-helpers";

let fake: Fake;

/** The stored text of the note that contains `needle` (frontmatter included). */
async function storedNote(page: Page, needle: string): Promise<string> {
  return await page.evaluate(async (n) => {
    const h = (
      globalThis as unknown as {
        __postapadTest: { ids(): string[]; text(id: string): Promise<string> };
      }
    ).__postapadTest;
    for (const id of h.ids()) {
      const t = await h.text(id);
      if (t.includes(n)) return t;
    }
    return "";
  }, needle);
}

test.beforeEach(async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
  fake = await fakeProvider(context);
  await stampsOff(page);
});

const lastBody = (): {
  messages: { role: string; content: string }[];
  temperature?: number;
  tools?: unknown;
} => JSON.parse(fake.seen[fake.seen.length - 1]!.body) as never;

test("AI off: no Chat tab, no chat commands, the chats database is never opened", async ({
  page,
}) => {
  await page.addInitScript(
    () => ((window as unknown as { __postapadE2E: boolean }).__postapadE2E = true),
  );
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await page.keyboard.press("Control+Shift+L");
  await expect(page.getByTestId("ai-tab-chat")).toHaveCount(0);
  await expect(page.getByTestId("menu-ai")).toHaveCount(0);
  const dbs = await page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name));
  expect(dbs.some((n) => n?.includes("ai-chats"))).toBe(false);
});

test("tabs switch with mouse and keyboard and the choice survives a reload", async ({ page }) => {
  await seedAi(page);
  await bootChat(page);
  await page.keyboard.press("Control+Shift+L");
  await expect(page.getByTestId("ai-tab-tasks")).toHaveAttribute("aria-selected", "true");
  await page.getByTestId("ai-tab-chat").click();
  await expect(page.getByTestId("chat-tab")).toBeVisible();
  await page.getByTestId("ai-tab-chat").focus();
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByTestId("ai-tab-tasks")).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowRight");
  await expect(page.getByTestId("ai-tab-chat")).toHaveAttribute("aria-selected", "true");
  await page.reload();
  await page.waitForFunction(() => "__postapadAi" in globalThis);
  await page.keyboard.press("Control+Shift+L");
  await expect(page.getByTestId("ai-tab-chat")).toHaveAttribute("aria-selected", "true");
});

test("Enter sends and the answer streams into one message; Shift+Enter is a new line; thinking stays collapsed", async ({
  page,
}) => {
  fake.reasoning = "pondering";
  await seedAi(page);
  await bootChat(page);
  await openChatTab(page);
  await page.getByTestId("chat-input").fill("a");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("b");
  await page.keyboard.press("Enter");
  await expect(aiMessages(page)).toHaveCount(1);
  await expect(aiMessages(page).getByTestId("chat-msg-text")).toHaveText("Hello world");
  await expect(aiMessages(page).first()).toHaveAttribute("data-state", "done"); // the request has reached the provider
  expect(lastBody().messages.at(-1)!.content).toBe("a\nb");
  await expect(userMessages(page)).toHaveCount(1);
  const thinking = page.getByTestId("chat-thinking");
  await expect(thinking).toBeVisible();
  expect(await thinking.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);
  await expect(aiMessages(page).getByTestId("chat-msg-model")).toContainText("fake-model");
});

test("Enter during an IME composition never sends and keeps the composed text", async ({
  page,
}) => {
  await seedAi(page);
  await bootChat(page);
  await openChatTab(page);
  const input = page.getByTestId("chat-input");
  await input.fill("한글");
  await input.dispatchEvent("compositionstart");
  await input.evaluate((el) =>
    el.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    ),
  );
  await expect(userMessages(page)).toHaveCount(0);
  expect(fake.seen).toHaveLength(0);
  await input.dispatchEvent("compositionend");
  await expect(input).toHaveValue("한글");
  await page.keyboard.press("Enter");
  await expect(userMessages(page)).toHaveCount(1);
  await expect(aiMessages(page).first()).toHaveAttribute("data-state", "done"); // the request has reached the provider
  expect(lastBody().messages.at(-1)!.content).toBe("한글");
});

test("Stop ends the request, keeps the partial text, and sending works again", async ({ page }) => {
  fake.hold = true;
  await seedAi(page);
  await bootChat(page);
  await openChatTab(page);
  await sendChat(page, "slow one");
  await expect(page.getByTestId("chat-stop")).toBeVisible();
  await expect.poll(() => fake.held.length).toBe(1);
  await page.getByTestId("chat-stop").click();
  await expect(aiMessages(page).first()).toHaveAttribute("data-state", "stopped");
  await expect(page.getByTestId("chat-send")).toBeVisible();
  fake.hold = false;
  await sendChat(page, "second");
  await expect(aiMessages(page)).toHaveCount(2);
  await expect(aiMessages(page).last()).toHaveAttribute("data-state", "done");
});

test("the open note is sent only after Add current note, and only once in that message", async ({
  page,
}) => {
  await seedAi(page);
  await bootChat(page);
  await page.getByTestId("new-note").click();
  await expect(page.locator(".editor-host .cm-content")).toHaveAttribute("contenteditable", "true");
  await page.evaluate(() =>
    (
      window as unknown as { __postapadEditor: { setValue(t: string): void } }
    ).__postapadEditor.setValue("Secret plan text\n"),
  );
  await openChatTab(page);
  await sendChat(page, "first");
  await expect(aiMessages(page)).toHaveCount(1);
  await expect(aiMessages(page).nth(0)).toHaveAttribute("data-state", "done"); // the request has reached the provider
  expect(fake.seen[0]!.body).not.toContain("Secret plan");
  await page.getByTestId("chat-add-note").click();
  await expect(page.getByTestId("chat-att")).toHaveCount(1);
  await sendChat(page, "second");
  await expect(aiMessages(page)).toHaveCount(2);
  await expect(aiMessages(page).nth(1)).toHaveAttribute("data-state", "done"); // the request has reached the provider
  const texts = lastBody().messages.map((m) => m.content);
  expect(texts.filter((c) => c.includes("Secret plan text"))).toHaveLength(1);
  await expect(page.getByTestId("chat-att")).toHaveCount(0);
  await sendChat(page, "third");
  await expect(aiMessages(page)).toHaveCount(3);
  await expect(aiMessages(page).nth(2)).toHaveAttribute("data-state", "done"); // the request has reached the provider
  // later turns resend it only as that message's history
  expect(
    lastBody()
      .messages.map((m) => m.content)
      .filter((c) => c.includes("Secret plan text")),
  ).toHaveLength(1);
});

test("chats persist across a reload in the profile's own database; the model per chat and its parameters apply", async ({
  page,
}) => {
  await seedAi(page, {
    profiles: [{ provider: "p1", model: "other-model", params: { temperature: 0.3 } }],
  });
  await bootChat(page);
  await openChatTab(page);
  await sendChat(page, "remember me");
  await expect(aiMessages(page)).toHaveCount(1);
  await expect(aiMessages(page).nth(0)).toHaveAttribute("data-state", "done"); // the request has reached the provider
  expect(lastBody()).not.toHaveProperty("temperature");
  await page.getByTestId("chat-model").click();
  await page.getByTestId("chat-model-input").fill("other-model");
  await page.getByTestId("chat-model-input").press("Enter");
  await sendChat(page, "again");
  await expect(aiMessages(page)).toHaveCount(2);
  await expect(aiMessages(page).nth(1)).toHaveAttribute("data-state", "done"); // the request has reached the provider
  expect(lastBody().temperature).toBe(0.3);
  await expect(aiMessages(page).first().getByTestId("chat-msg-model")).toContainText("fake-model");
  await expect(aiMessages(page).last().getByTestId("chat-msg-model")).toContainText("other-model");
  const name = await page.evaluate(() =>
    (globalThis as unknown as { __postapadAi: ChatHook }).__postapadAi.chatDbName(),
  );
  expect(name).toBe("postapad-ai-chats");
  await page.reload();
  await page.waitForFunction(() => "__postapadAi" in globalThis);
  await page.keyboard.press("Control+Shift+L");
  await expect(userMessages(page)).toHaveCount(2);
  await expect(page.getByTestId("chat-title")).toHaveText("remember me");
});

test("an over-long message is refused and not stored; an old history is dropped with a notice", async ({
  page,
}) => {
  await seedAi(page, {
    profiles: [{ provider: "p1", model: null, params: { contextLength: 2048 } }],
  });
  await bootChat(page);
  await openChatTab(page);
  await sendChat(page, "한".repeat(1500));
  await expect(page.getByTestId("chat-problem")).toContainText("too long");
  await expect(userMessages(page)).toHaveCount(0);
  await page.getByTestId("chat-input").fill("");
  for (const n of ["a", "b", "c"]) {
    await sendChat(page, (n === "a" ? "가" : n === "b" ? "나" : "다").repeat(500));
    await expect(aiMessages(page)).toHaveCount(n === "a" ? 1 : n === "b" ? 2 : 3);
    await expect(aiMessages(page).last()).toHaveAttribute("data-state", "done"); // the request has reached the provider
  }
  await expect(page.getByTestId("chat-notice-history-cut").first()).toBeVisible();
  const last = lastBody().messages;
  expect(last.at(-1)!.content.startsWith("다")).toBe(true);
});

test("an answer cut at the length limit offers Continue, which appends to the same message", async ({
  page,
}) => {
  fake.finish = "length";
  fake.answer = ["part one "];
  await seedAi(page);
  await bootChat(page);
  await openChatTab(page);
  await sendChat(page, "long please");
  await expect(page.getByTestId("chat-notice-length-cut")).toBeVisible();
  fake.finish = "stop";
  fake.answer = ["part two"];
  await page.getByTestId("chat-continue").click();
  await expect(aiMessages(page)).toHaveCount(1);
  await expect(aiMessages(page).getByTestId("chat-msg-text")).toHaveText("part one part two");
  await expect(page.getByTestId("chat-notice-length-cut")).toHaveCount(0);
});

test("Insert into note proposes a suggestion; one undo after accepting restores the note; Esc rejects", async ({
  page,
}) => {
  fake.answer = ["Inserted answer"];
  fake.reasoning = "never inserted";
  await seedAi(page);
  await bootChat(page);
  await page.getByTestId("new-note").click();
  await expect(page.locator(".editor-host .cm-content")).toHaveAttribute("contenteditable", "true");
  const ed = (p: typeof page) =>
    p.evaluate(() =>
      (
        window as unknown as { __postapadEditor: { getValue(): string } }
      ).__postapadEditor.getValue(),
    );
  await page.evaluate(() => {
    const e = (
      window as unknown as {
        __postapadEditor: { setValue(t: string): void; setSelection(a: number): void };
      }
    ).__postapadEditor;
    e.setValue("Line one\n");
    e.setSelection(8);
  });
  await openChatTab(page);
  await sendChat(page, "give me text");
  await expect(aiMessages(page)).toHaveCount(1);
  const before = await ed(page);
  await page.getByTestId("chat-insert").click();
  await expect(page.getByTestId("ai-inline-bar")).toBeVisible();
  expect(await ed(page)).toBe(before);
  await page.keyboard.press("Alt+Enter");
  await expect.poll(() => ed(page)).toContain("Inserted answer");
  expect(await ed(page)).not.toContain("never inserted");
  await page.keyboard.press("Control+Z");
  await expect.poll(() => ed(page)).toBe(before);
  // again, then reject
  await page.getByTestId("chat-insert").click();
  await expect(page.getByTestId("ai-inline-bar")).toBeVisible();
  await page.locator(".editor-host .cm-content").click();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("ai-inline-bar")).toHaveCount(0);
  expect(await ed(page)).toBe(before);
});

test("Save as note (full transcript) writes fixed English labels and a link back, without thinking; the chip reopens the chat", async ({
  page,
}) => {
  fake.reasoning = "hidden thoughts";
  await seedAi(page, {}, { lang: "ko" });
  await bootChat(page);
  await openChatTab(page);
  await sendChat(page, "Please greet");
  await expect(aiMessages(page)).toHaveCount(1);
  await page.getByTestId("chat-menu").click();
  await page.getByTestId("chat-save").click();
  await expect(page.getByTestId("chat-save-preview")).toContainText("**You**");
  await expect(page.getByTestId("chat-save-preview")).toContainText("**AI** · fake-model");
  await page.getByTestId("chat-save-go").click();
  await expect(page.getByTestId("chat-save-dialog")).toHaveCount(0);
  await expect.poll(() => storedNote(page, "ai-chat: ")).toContain("**You**");
  const text = await storedNote(page, "ai-chat: ");
  expect(text).toContain("ai-chat: ");
  expect(text).toContain("**You**\n\nPlease greet");
  expect(text).toContain("**AI** · fake-model\n\nHello world");
  expect(text).not.toContain("hidden thoughts");
  await expect(page.getByTestId("chat-link-chip")).toBeVisible();
  await page.getByTestId("ai-tab-tasks").click();
  await page.getByTestId("chat-link-open").click();
  await expect(page.getByTestId("ai-tab-chat")).toHaveAttribute("aria-selected", "true");
  await expect(userMessages(page)).toHaveCount(1);
});

test("Save as note (AI summary): streams, becomes editable when done, saves the edited text; Cancel writes nothing", async ({
  page,
}) => {
  await seedAi(page);
  await bootChat(page);
  await openChatTab(page);
  await sendChat(page, "topic");
  await expect(aiMessages(page)).toHaveCount(1);
  fake.answer = ["# Sum title\n\n", "- point one"];
  await page.getByTestId("chat-menu").click();
  await page.getByTestId("chat-save").click();
  await page.getByTestId("chat-save-summary").check();
  await page.getByTestId("chat-summary-run").click();
  const area = page.getByTestId("chat-summary-text");
  await expect(area).toBeEnabled();
  await expect(area).toHaveValue("- point one");
  await expect(page.getByTestId("chat-save-note-title")).toHaveValue("Sum title");
  await area.fill("- point one\n- edited");
  const notesBefore = await page.getByTestId("note-item").count();
  await page.getByTestId("chat-save-cancel").click();
  await expect(page.getByTestId("note-item")).toHaveCount(notesBefore);
  await page.getByTestId("chat-menu").click();
  await page.getByTestId("chat-save").click();
  await page.getByTestId("chat-save-summary").check();
  await page.getByTestId("chat-summary-run").click();
  await expect(page.getByTestId("chat-summary-text")).toBeEnabled();
  await page.getByTestId("chat-summary-text").fill("- point one\n- edited");
  await page.getByTestId("chat-save-go").click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as { __postapadEditor: { getValue(): string } }
        ).__postapadEditor.getValue(),
      ),
    )
    .toContain("- point one\n- edited");
});

test("the key never appears in stored chats, what was sent, a saved note or the page", async ({
  page,
}) => {
  await seedAi(page);
  await bootChat(page);
  await openChatTab(page);
  await sendChat(page, "hello there");
  await expect(aiMessages(page)).toHaveCount(1);
  await expect(aiMessages(page).nth(0)).toHaveAttribute("data-state", "done"); // the request has reached the provider
  await aiMessages(page).first().locator("summary", { hasText: "What was sent" }).click();
  expect(await page.getByTestId("chat-sent-body").textContent()).not.toContain(SECRET);
  expect(await dump(page)).not.toContain(SECRET);
  expect(fake.seen[0]!.auth).toContain(SECRET); // only the header carries it
  await page.getByTestId("chat-menu").click();
  await page.getByTestId("chat-save").click();
  await expect(page.getByTestId("chat-save-preview")).not.toContainText(SECRET);
  await page.getByTestId("chat-save-go").click();
  const text = await page.evaluate(() =>
    (window as unknown as { __postapadEditor: { getValue(): string } }).__postapadEditor.getValue(),
  );
  expect(text).not.toContain(SECRET);
});

test("Delete moves a chat to Deleted chats; Restore returns it; Delete forever needs a confirm", async ({
  page,
}) => {
  await seedAi(page);
  await bootChat(page);
  await openChatTab(page);
  await sendChat(page, "to be deleted");
  await expect(aiMessages(page)).toHaveCount(1);
  await page.getByTestId("chat-menu").click();
  await page.getByTestId("chat-delete").click();
  await page.getByTestId("chat-switch").click();
  await page.getByTestId("chat-deleted-open").click();
  await expect(page.getByTestId("chat-deleted-item")).toHaveCount(1);
  await page.getByTestId("chat-restore").click();
  await expect(page.getByTestId("chat-deleted-item")).toHaveCount(0);
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByTestId("chat-switch").click();
  await page.getByTestId("chat-list-item").filter({ hasText: "to be deleted" }).click();
  await expect(userMessages(page)).toHaveCount(1);
  await page.getByTestId("chat-menu").click();
  await page.getByTestId("chat-delete").click();
  await page.getByTestId("chat-switch").click();
  await page.getByTestId("chat-deleted-open").click();
  await page.getByTestId("chat-purge").click();
  await expect(page.getByTestId("chat-deleted-item")).toHaveCount(1); // not yet: asks first
  await page.getByTestId("chat-purge-confirm").click();
  await expect(page.getByTestId("chat-deleted-item")).toHaveCount(0);
  const d = JSON.parse(await dump(page)) as { chats: unknown[]; messages: unknown[] };
  expect(d.chats.some((c) => JSON.stringify(c).includes("to be deleted"))).toBe(false);
});

test("a second tab cannot answer the same chat at once and sees what the first tab wrote", async ({
  page,
  context,
}) => {
  await seedAi(page);
  await bootChat(page);
  await openChatTab(page);
  await sendChat(page, "first tab says hi");
  await expect(aiMessages(page)).toHaveCount(1);
  const other = await context.newPage();
  await seedAi(other);
  await bootChat(other);
  await openChatTab(other);
  await expect(other.getByTestId("chat-title")).toHaveText("first tab says hi");
  fake.hold = true;
  await sendChat(page, "slow");
  await expect.poll(() => fake.held.length).toBe(1);
  await other.getByTestId("chat-input").fill("me too");
  await other.keyboard.press("Enter");
  await expect(other.getByTestId("chat-problem")).toContainText("another tab");
  fake.hold = false;
  await releaseHeld(fake);
  await expect(userMessages(other)).toHaveCount(2);
});
