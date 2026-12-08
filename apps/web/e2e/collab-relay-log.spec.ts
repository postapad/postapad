// A live note between two paired contexts through the REAL native relay (a build that writes every frame to a file,
// scripts/e2e/relay.mjs): text typed on both sides travels over the `sync` and `awareness` channels, over the direct
// WebRTC path and over the forced relay forwarder, and none of it may appear in the relay's recording, in any common
// encoding. The forwarded run also proves the recording sees the traffic at all (it grows while the sides type).
// Runs from its own config, which builds and starts the relay:
//   npx playwright test -c playwright.relay.config.ts collab-relay-log
import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
  WEBRTC_ARGS,
  device,
  guestDevice,
  guestEditor,
  guestText,
  type Hooks,
  hostEditor,
  hostText,
  newNote,
  pair,
  shareLive,
  typeAtEnd,
  typeAtStart,
} from "./collab-helpers";
import { findAny } from "./relay-canary";

test.use({ launchOptions: WEBRTC_ARGS });

const RELAY_URL = `ws://127.0.0.1:${process.env.E2E_RELAY_PORT ?? "6173"}/`;
const LOG = process.env.E2E_RELAY_LOG ?? "";
const frames = () => readFileSync(LOG);

/** Clicks "yes" on the relay questions of both pages and takes the invitation, until the guest's replica is live. */
async function joinAnswering(host: Page, guest: Page): Promise<void> {
  let joined = false;
  await expect
    .poll(
      async () => {
        for (const p of [host, guest]) {
          const yes = p.getByTestId("session-question-yes-0");
          if (await yes.isVisible()) await yes.click();
        }
        const invite = guest.getByTestId("live-invite");
        if (!joined && (await invite.isVisible())) {
          await guest.getByTestId("live-join").click();
          joined = true;
        }
        return (
          joined &&
          (await guest.evaluate(() =>
            (globalThis as unknown as Hooks).__postapadLiveTest.guestLive(),
          ))
        );
      },
      { timeout: 90_000, intervals: [250, 500, 1000] },
    )
    .toBe(true);
}

async function run(
  page: Page,
  browser: Parameters<typeof guestDevice>[0],
  tag: string,
  mode: "direct" | "forwarded",
): Promise<void> {
  const title = `Zebra-Title-${tag} 카나리아제목`;
  const fromHost = `Walrus-Host-${tag} 호스트-카나리아`;
  const fromGuest = `Quokka-Guest-${tag} 게스트-카나리아`;
  const atStart = `Ibis-Start-${tag}`;

  await device(page, RELAY_URL, false);
  const b = await guestDevice(browser, RELAY_URL);
  await pair(page, b.page);
  if (mode === "forwarded")
    for (const p of [page, b.page])
      await p.evaluate(() =>
        (globalThis as unknown as Hooks).__postapadSessionTest?.disableDirect(),
      );

  const id = await newNote(page, `# ${title}\nbody line\n`);
  await shareLive(page, "co-edit");
  await joinAnswering(page, b.page);
  await expect(guestEditor(b.page)).toContainText("body line");

  const before = frames().length;
  await typeAtEnd(page, hostEditor(page), fromHost);
  await expect.poll(() => guestText(b.page)).toContain(fromHost);
  await typeAtEnd(b.page, guestEditor(b.page), fromGuest);
  await expect.poll(() => hostText(page, id)).toContain(fromGuest);
  await typeAtStart(b.page, guestEditor(b.page), atStart);
  await expect.poll(() => hostText(page, id)).toContain(atStart);
  await expect
    .poll(async () => (await guestText(b.page)) === (await hostText(page, id)))
    .toBe(true);

  const log = frames();
  expect(log.includes(Buffer.from('"t":"hello"'))).toBe(true); // the recording works at all
  if (mode === "forwarded") expect(log.length - before).toBeGreaterThan(0);
  expect(findAny(log, [title, fromHost, fromGuest, atStart])).toEqual([]);
  expect(b.problems).toEqual([]);
  await b.ctx.close();
}

test.describe("a live note through the real relay", () => {
  test.describe.configure({ mode: "serial" });
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== "chromium", "Chromium only");
    expect(LOG, "E2E_RELAY_LOG (set by playwright.relay.config.ts)").not.toBe("");
  });

  test("direct path: the relay sees no note text or presence", async ({ page, browser }) => {
    test.setTimeout(150_000);
    await run(page, browser, "3a91", "direct");
  });

  test("forced forwarder path: the relay carries the traffic and sees no note text", async ({
    page,
    browser,
  }) => {
    test.setTimeout(150_000);
    await run(page, browser, "4c27", "forwarded");
  });
});
