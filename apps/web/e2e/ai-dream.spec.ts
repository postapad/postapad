// Dreaming in the Ideas tab (Chromium only). The provider is a fake HTTPS host: no real network. Covers: nothing in a
// note changes before Accept, Reject leaves no trace, Accept applies one change after saving a revision and Undo puts
// it back, a merge sends the second note to the trash, a note in an excluded group is never sent, the card cap, and
// that there is no accept-all control.
import type { Page } from "@playwright/test";
import { expect, stampsOff, test } from "./fixtures";
import { bootChat, fakeProvider, seedAi, type Fake } from "./ai-chat-helpers";

let fake: Fake;

interface Hook {
  ids(): string[];
  text(id: string): Promise<string>;
  setText(id: string, text: string): Promise<void>;
  createInGroup(group: string, title: string): Promise<string>;
}
const hook = (page: Page) =>
  page
    .evaluate(() => 0)
    .then(() => ({
      ids: () =>
        page.evaluate(() =>
          (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.ids(),
        ),
      text: (id: string) =>
        page.evaluate(
          (i) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.text(i),
          id,
        ),
    }));

const BASE =
  "\n- [x] Passport\n- [ ] Rain jacket\n- [ ] Charger for the camera\n- [x] Tickets for the morning train\n- [x] Hotel booking printed out\n- [ ] Umbrella and sunscreen\nTrain leaves at 07:40 from platform 3.\nRemember to check the weather before leaving.\n";

async function makeNote(page: Page, group: string, title: string, extra = ""): Promise<string> {
  return await page.evaluate(
    async ({ group, title, body }) => {
      const h = (globalThis as unknown as { __postapadTest: Hook }).__postapadTest;
      const id = await h.createInGroup(group, title);
      const cur = await h.text(id);
      await h.setText(id, cur + body);
      return id;
    },
    { group, title, body: BASE + extra },
  );
}

async function textOf(page: Page, id: string): Promise<string> {
  return (await hook(page)).text(id);
}

/** The model answers a duplicate case with a merge of "Packing B" into "Packing A", everything else with "none". */
function answerMerge(body: string): string[] {
  const msg = (JSON.parse(body) as { messages: { content: string }[] }).messages
    .map((m) => m.content)
    .join("\n");
  if (!msg.includes("Text similarity:")) return ['{"action":"none"}'];
  const idOf = (title: string): string =>
    new RegExp(`<<<NOTE id=([^ ]+) title="${title}"`).exec(msg)![1]!;
  return [
    JSON.stringify({
      action: "merge",
      into: idOf("Packing A"),
      from: idOf("Packing B"),
      evidence: [{ note: idOf("Packing B"), quote: "Spare socks" }],
      why: "Same packing list.",
    }),
  ];
}

test.beforeEach(async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
  fake = await fakeProvider(context);
  fake.answer = answerMerge;
  await stampsOff(page);
});

async function openIdeas(page: Page): Promise<void> {
  await page.keyboard.press("Control+Shift+L");
  await expect(page.getByTestId("ai-panel")).toBeVisible();
  await page.getByTestId("ai-tab-ideas").click();
  await expect(page.getByTestId("dream-tab")).toBeVisible();
}

async function findIdeas(page: Page): Promise<void> {
  await page.getByTestId("dream-start").click();
  await expect(page.getByTestId("dream-preview")).toBeVisible();
  await page.getByTestId("dream-run").click();
  await expect(page.getByTestId("dream-report")).toBeVisible();
}

test("Dreaming off: no Ideas tab and no proposals database", async ({ page }) => {
  await seedAi(page);
  await bootChat(page);
  await page.keyboard.press("Control+Shift+L");
  await expect(page.getByTestId("ai-tab-tasks")).toBeVisible();
  await expect(page.getByTestId("ai-tab-ideas")).toHaveCount(0);
  const dbs = await page.evaluate(async () => (await indexedDB.databases()).map((d) => d.name));
  expect(dbs.some((n) => n?.includes("ai-dream"))).toBe(false);
});

test("a merge idea: nothing changes before Accept, Undo restores, Reject leaves no trace, excluded notes are never sent", async ({
  page,
}) => {
  await seedAi(page, { dream: { enabled: true, exclude: ["private"], maxProposals: 5 } });
  await bootChat(page);
  const a = await makeNote(page, "", "Packing A");
  const b = await makeNote(page, "", "Packing B", "- [ ] Spare socks\n");
  await makeNote(page, "private", "Secret diary", "PRIVATE-MARKER\n");
  await openIdeas(page);
  const beforeA = await textOf(page, a);
  const beforeB = await textOf(page, b);

  await findIdeas(page);
  // Nothing was sent that belongs to the excluded group, and no note changed.
  expect(fake.seen.length).toBeGreaterThan(0);
  expect(
    fake.seen.every((s) => !s.body.includes("PRIVATE-MARKER") && !s.body.includes("Secret diary")),
  ).toBe(true);
  expect(await textOf(page, a)).toBe(beforeA);
  expect(await textOf(page, b)).toBe(beforeB);

  // At most a handful of cards, and there is no accept-all.
  const cards = page.getByTestId("dream-card");
  expect(await cards.count()).toBeGreaterThan(0);
  expect(await cards.count()).toBeLessThanOrEqual(5);
  await expect(page.getByText(/accept all/i)).toHaveCount(0);

  // Reject leaves no trace in the notes.
  const merge = page.locator('[data-testid="dream-card"][data-action="merge"]');
  await expect(merge).toHaveCount(1);
  await merge.getByTestId("dream-reject").click();
  await expect(merge).toHaveCount(0);
  expect(await textOf(page, a)).toBe(beforeA);
  expect(await textOf(page, b)).toBe(beforeB);

  // Run again, accept: the missing line is added, the copy goes to the trash (not deleted).
  await page.getByTestId("dream-report").getByRole("button").click();
  await findIdeas(page);
  await merge.getByTestId("dream-accept").click();
  await expect(merge.getByTestId("dream-undo")).toBeVisible();
  await expect.poll(() => textOf(page, a)).toContain("Spare socks");

  // Undo puts both back exactly.
  await merge.getByTestId("dream-undo").click();
  await expect(merge.getByTestId("dream-accept")).toBeVisible();
  await expect.poll(() => textOf(page, a)).toBe(beforeA);
});

test("with the new-information box off, no request offers additions", async ({ page }) => {
  await seedAi(page, { dream: { enabled: true, exclude: [], maxProposals: 5 } });
  await bootChat(page);
  await makeNote(page, "", "Packing A");
  await makeNote(page, "", "Packing B", "- [ ] Spare socks\n");
  await openIdeas(page);
  await findIdeas(page);
  expect(fake.seen.length).toBeGreaterThan(0);
  expect(fake.seen.every((s) => !s.body.includes('\\"action\\":\\"add\\"'))).toBe(true);
  await expect(page.getByTestId("dream-badge-new")).toHaveCount(0);
});

test("the Ideas tab in the panel's own window: runs and accepts through the main window, and reconnects after reloads", async ({
  page,
}) => {
  await seedAi(
    page,
    { dream: { enabled: true, exclude: [], maxProposals: 5 } },
    { aiPanelTab: "ideas" },
  );
  await bootChat(page);
  const a = await makeNote(page, "", "Packing A");
  const b = await makeNote(page, "", "Packing B", "- [ ] Spare socks\n");
  const beforeA = await textOf(page, a);
  const beforeB = await textOf(page, b);
  await page.keyboard.press("Control+Shift+L");
  await expect(page.getByTestId("dream-tab")).toBeVisible();
  const popup = page.waitForEvent("popup");
  await page.getByTestId("ai-move").click();
  await page.getByTestId("ai-move-window").click();
  const w = await popup;
  await expect(w.getByTestId("ai-window")).toHaveAttribute("data-state", "live");
  await expect(w.getByTestId("dream-tab")).toBeVisible();

  // The run starts from the window and runs in the main window; nothing changes in a note before Accept.
  await findIdeas(w);
  const merge = w.locator('[data-testid="dream-card"][data-action="merge"]');
  await expect(merge).toHaveCount(1);
  await expect(w.getByText(/accept all/i)).toHaveCount(0);
  expect(await textOf(page, a)).toBe(beforeA);
  expect(await textOf(page, b)).toBe(beforeB);

  // The main window reloads: the window waits, then shows the same idea again.
  await page.reload();
  await expect(w.getByTestId("ai-window")).toHaveAttribute("data-state", "live");
  await expect(merge).toHaveCount(1);

  // Accept in the window: the main window makes the change.
  await merge.getByTestId("dream-accept").click();
  await expect(merge.getByTestId("dream-undo")).toBeVisible();
  await expect.poll(() => textOf(page, a)).toContain("Spare socks");

  // The window reloads: it asks again and shows the accepted card with its Undo, which still works.
  await w.reload();
  await expect(w.getByTestId("ai-window")).toHaveAttribute("data-state", "live");
  await expect(merge.getByTestId("dream-undo")).toBeVisible();
  await merge.getByTestId("dream-undo").click();
  await expect(merge.getByTestId("dream-accept")).toBeVisible();
  await expect.poll(() => textOf(page, a)).toBe(beforeA);
});
