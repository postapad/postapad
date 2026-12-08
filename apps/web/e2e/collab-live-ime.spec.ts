// Korean composition on one device of a live note while the other device types before and after the composing line,
// between two real browser contexts (the in-page peer cases are in collab-ime.spec.ts). Real composition events go
// through the Chromium protocol. Each syllable ends up exactly once, the peer's text is neither lost nor doubled,
// and both replicas end identical. Plain, formatted and full editor modes.
import type { CDPSession } from "@playwright/test";
import { expect, test } from "./fixtures";
import { FakeRelay, RELAY_URL } from "./fake-relay";
import {
  WEBRTC_ARGS,
  caretAtBodyStart,
  device,
  guestDevice,
  guestEditor,
  guestText,
  hostEditor,
  hostText,
  join,
  newNote,
  pair,
  shareLive,
  typeAtEnd,
  typeAtStart,
} from "./collab-helpers";

test.use({
  launchOptions: async ({ browserName }, use) => {
    await use(browserName === "chromium" ? WEBRTC_ARGS : {});
  },
});

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== "chromium", "IME events are driven through the Chromium protocol");
});

const setComposition = (cdp: CDPSession, text: string) =>
  cdp.send("Input.imeSetComposition", {
    text,
    selectionStart: text.length,
    selectionEnd: text.length,
  });

const count = (s: string, piece: string) => s.split(piece).length - 1;

test("the host composes Korean while the guest types before and after the line, in every mode", async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  const relay = new FakeRelay();
  await device(page, RELAY_URL, false, relay);
  const b = await guestDevice(browser, RELAY_URL, relay);
  await pair(page, b.page);

  const id = await newNote(page, "첫 줄\n둘째 줄\n셋째 줄\n");
  await shareLive(page, "co-edit");
  await join(b.page);
  await expect(guestEditor(b.page)).toContainText("셋째 줄");
  const cdp = await page.context().newCDPSession(page);

  const rounds = [
    {
      mode: "markdown",
      syllables: ["ㅎ", "하", "한", "한ㄱ", "한그", "한글"],
      before: "(a)",
      after: "(b)",
    },
    {
      mode: "formatted",
      syllables: ["ㄴ", "나", "낫", "낫ㅁ", "낫므", "낫말"],
      before: "(c)",
      after: "(d)",
    },
    {
      mode: "full",
      syllables: ["ㅅ", "서", "선", "선ㅇ", "선우", "선움"],
      before: "(e)",
      after: "(f)",
    },
  ] as const;

  for (const r of rounds) {
    await page.getByTestId(`mode-${r.mode}`).click();
    // The caret goes to the end of the second line of the host's editor.
    await caretAtBodyStart(page, hostEditor(page));
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("End");

    const final = r.syllables[r.syllables.length - 1]!;
    for (const [n, step] of r.syllables.entries()) {
      await setComposition(cdp, step);
      if (n === 1) await typeAtStart(b.page, guestEditor(b.page), r.before);
      if (n === 3) await typeAtEnd(b.page, guestEditor(b.page), r.after);
    }
    // The guest's text has reached the host's replica of the note; the editor still holds the composition.
    await expect.poll(() => hostText(page, id)).toContain(r.after);
    await cdp.send("Input.insertText", { text: final });

    await expect.poll(() => hostEditor(page).innerText()).toContain(final);
    await expect
      .poll(async () => (await guestText(b.page)) === (await hostText(page, id)))
      .toBe(true);
    const text = (await hostText(page, id))!;
    expect(count(text, final), `${r.mode}: the word once`).toBe(1);
    expect(count(text, r.before), `${r.mode}: before`).toBe(1);
    expect(count(text, r.after), `${r.mode}: after`).toBe(1);
    expect(text, r.mode).toContain("둘째 줄");
  }
  expect(b.problems).toEqual([]);
  await b.ctx.close();
});
