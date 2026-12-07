// AI chat with "Search my notes" (Chromium only): off by default (no tools in the request); on, the model reads a note
// through the tool loop and its citations are checked: a real quote opens the note with the passage selected, a made-up
// one is shown as unverified.
import { expect, stampsOff, test } from "./fixtures";
import {
  aiMessages,
  bootChat,
  fakeProvider,
  openChatTab,
  seedAi,
  sendChat,
  type Fake,
} from "./ai-chat-helpers";

let fake: Fake;
const NOTE_TEXT = "Intro line\nThe launch is on Friday morning.\nLast line\n";

test.beforeEach(async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
  fake = await fakeProvider(context);
  await stampsOff(page);
});

const toolCall = (id: string, name: string, args: unknown): unknown[] => [
  {
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            { index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } },
          ],
        },
      },
    ],
  },
  { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
];
const text = (s: string): unknown[] => [
  { choices: [{ index: 0, delta: { content: s } }] },
  { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
];

test("off by default; on, a verified citation opens the note with the passage selected and a made-up quote is unverified", async ({
  page,
}) => {
  await seedAi(page, { explore: true });
  await bootChat(page);
  await page.getByTestId("new-note").click();
  await expect(page.locator(".editor-host .cm-content")).toHaveAttribute("contenteditable", "true");
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (globalThis as unknown as { __postapadTest: { ids(): string[] } }).__postapadTest.ids()
            .length,
      ),
    )
    .toBe(1);
  const id = await page.evaluate(async (t) => {
    const h = (
      globalThis as unknown as {
        __postapadTest: { ids(): string[]; setBody(id: string, body: string): Promise<void> };
      }
    ).__postapadTest;
    const first = h.ids()[0]!;
    await h.setBody(first, t);
    return first;
  }, NOTE_TEXT);
  await openChatTab(page);
  // off by default: no tools in the request
  await sendChat(page, "plain question");
  await expect(aiMessages(page)).toHaveCount(1);
  await expect(aiMessages(page).nth(0)).toHaveAttribute("data-state", "done"); // the request has reached the provider
  expect(JSON.parse(fake.seen[0]!.body)).not.toHaveProperty("tools");
  // turn it on for this chat
  await expect(page.getByTestId("chat-explore")).not.toBeChecked();
  await page.getByTestId("chat-explore").check();
  fake.script = (body) => {
    const hasResult = body.includes('"role":"tool"');
    return hasResult
      ? text(
          `It is on Friday [cite:${id} "The launch is on Friday morning."] but also [cite:${id} "Saturday evening party"].`,
        )
      : toolCall("call_1", "read_note", { id });
  };
  await sendChat(page, "when is the launch?");
  await expect(aiMessages(page)).toHaveCount(2);
  const last = aiMessages(page).last();
  await expect(last.getByTestId("chat-cite")).toHaveCount(2);
  await expect(last.getByTestId("chat-cite").first()).toHaveAttribute("data-status", "verified");
  await expect(last.getByTestId("chat-cite").nth(1)).toHaveAttribute(
    "data-status",
    "quote-not-found",
  );
  expect(JSON.parse(fake.seen.at(-1)!.body)).toHaveProperty("tools");
  await expect(last.getByTestId("chat-steps")).toBeVisible();
  // clicking the verified chip opens the note and selects the quoted passage
  await page.getByTestId("new-note").click();
  await expect(page.locator(".editor-host .cm-content")).toHaveAttribute("contenteditable", "true");
  await last.getByTestId("chat-cite").first().click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const e = (
          window as unknown as {
            __postapadEditor: { getValue(): string; getSelection(): { from: number; to: number } };
          }
        ).__postapadEditor;
        const s = e.getSelection();
        return e.getValue().slice(s.from, s.to);
      }),
    )
    .toBe("The launch is on Friday morning.");
});
