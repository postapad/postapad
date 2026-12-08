// A live note when one side cannot send: the guest's outgoing changes are held (as on a link that stalled) while both
// devices keep editing, then released. Both replicas must end with the same text holding every edit exactly once, and
// the host's note file must match. Chromium only (WebRTC between two headless contexts).
import { expect, test } from "./fixtures";
import { FakeRelay, RELAY_URL } from "./fake-relay";
import {
  WEBRTC_ARGS,
  device,
  guestDevice,
  guestEditor,
  guestText,
  type Hooks,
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
  test.skip(browserName !== "chromium", "Chromium only");
});

test("both edit while the guest cannot send; after it reconnects both hold the same text", async ({
  page,
  browser,
}) => {
  test.setTimeout(150_000);
  const relay = new FakeRelay();
  await device(page, RELAY_URL, false, relay);
  const b = await guestDevice(browser, RELAY_URL, relay);
  await pair(page, b.page);

  const id = await newNote(page, "base line\nend line\n");
  await shareLive(page, "co-edit");
  await join(b.page);
  await expect(guestEditor(b.page)).toContainText("end line");

  await b.page.evaluate(() =>
    (globalThis as unknown as Hooks).__postapadLiveTest.holdGuestOutgoing(true),
  );
  await typeAtStart(b.page, guestEditor(b.page), "[guest offline 안녕]");
  await expect.poll(() => guestText(b.page)).toContain("[guest offline 안녕]");
  await typeAtEnd(page, hostEditor(page), "[host meanwhile]");
  // The guest still receives while its own sending is held; its own edit has not reached the host.
  await expect.poll(() => guestText(b.page)).toContain("[host meanwhile]");
  expect(await hostText(page, id)).not.toContain("[guest offline 안녕]");

  await b.page.evaluate(() =>
    (globalThis as unknown as Hooks).__postapadLiveTest.holdGuestOutgoing(false),
  );
  await expect.poll(() => hostText(page, id)).toContain("[guest offline 안녕]");
  await expect
    .poll(async () => (await guestText(b.page)) === (await hostText(page, id)))
    .toBe(true);

  const text = (await hostText(page, id))!;
  for (const piece of ["[guest offline 안녕]", "[host meanwhile]", "base line", "end line"])
    expect(text.split(piece).length - 1, piece).toBe(1);
  await expect
    .poll(() => page.evaluate((i) => (globalThis as unknown as Hooks).__postapadTest.text(i), id))
    .toBe(text);
  expect(b.problems).toEqual([]);
  await b.ctx.close();
});
