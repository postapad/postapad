// Two browser contexts exchange frames over the L0 links of this app: a WebRTC data channel and the relay forwarder.
// The relay here is the in-test FakeRelay (e2e/fake-relay.ts). When crates/postapad-relay-native lands on this branch,
// replace `FakeRelay` + `attach` by starting the native relay (scripts/e2e/relay.mjs, forward enabled) and pass its
// ws://127.0.0.1:<port> as `relayUrl`; the rest of the spec is unchanged.
import { expect, test } from "./fixtures";
import { FakeRelay } from "./fake-relay";
import type { LinkTestResult } from "../src/net/link-test-hook";

// Chromium hides local addresses behind mDNS names that two contexts of a headless browser cannot always resolve.
// The switch is Chromium's own: WebKit on Linux refuses to start with an option it does not know.
test.use({
  launchOptions: [
    async ({ browserName }, use) =>
      use(
        browserName === "chromium"
          ? { args: ["--disable-features=WebRtcHideLocalIpsWithMdns"] }
          : {},
      ),
    { scope: "worker" },
  ],
});

const RELAY = "ws://127.0.0.1:47999/";
const ROOM = `pair:${"A".repeat(43)}`;

interface Hook {
  __postapadLinkTest: {
    run(o: {
      relayUrl: string;
      room: string;
      role: "a" | "b";
      mode: "direct" | "forward";
    }): Promise<LinkTestResult>;
  };
}

for (const mode of ["direct", "forward"] as const) {
  test(`two contexts exchange frames over the ${mode} link`, async ({ browser, browserName }) => {
    // Playwright's WebKit on Linux offers only mDNS (.local) host candidates, which nothing in the headless run
    // resolves, and it has no switch like Chromium's above to offer the address itself: there even two peer
    // connections in one page stay in "new". The forward case below still runs there.
    test.skip(
      mode === "direct" && browserName === "webkit" && process.platform === "linux",
      "Playwright's WebKit on Linux cannot connect two peers here (mDNS-only host candidates)",
    );
    const relay = new FakeRelay({ forward: true });
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    // Contexts here are not the `page` fixture, so collect problems by hand.
    const problems: string[] = [];
    for (const p of [pageA, pageB]) {
      p.on("pageerror", (e) => problems.push(String(e)));
      p.on("console", (m) => {
        if (m.type() === "error") problems.push(m.text());
      });
      await relay.attach(p, RELAY);
    }
    const url = `/?linkRelay=${encodeURIComponent(RELAY)}`;
    await Promise.all([pageA.goto(url), pageB.goto(url)]);
    await Promise.all(
      [pageA, pageB].map((p) =>
        p.waitForFunction(() => "__postapadLinkTest" in globalThis, undefined, { timeout: 30_000 }),
      ),
    );

    // Some browser builds have no WebRTC at all (Playwright's WebKit on Windows); the app then reports the direct
    // link as unsupported and uses the forwarder, which the other case covers.
    if (
      mode === "direct" &&
      !(await pageA.evaluate(() => typeof RTCPeerConnection !== "undefined"))
    ) {
      await ctxA.close();
      await ctxB.close();
      test.skip(true, "this browser build has no WebRTC");
    }

    const go = (role: "a" | "b", page: typeof pageA) =>
      page.evaluate((o) => (globalThis as unknown as Hook).__postapadLinkTest.run(o), {
        relayUrl: RELAY,
        room: ROOM,
        role,
        mode,
      });
    const [a, b] = await Promise.all([go("a", pageA), go("b", pageB)]);

    const kind = mode === "direct" ? "webrtc-dc" : "relay-forward";
    for (const r of [a, b]) {
      expect(r.kind).toBe(kind);
      expect(r.sizes).toEqual([1, 1200, 16384]); // the largest frame the link contract allows
      expect(r.oversizeRejected).toBe(true);
      expect(r.closed).toBe(false);
    }
    // No default STUN host: the relay advertised none, so none was used.
    expect(a.iceServers).toBe(0);
    if (mode === "direct")
      expect(relay.binaryFrames).toBe(0); // nothing went through the forwarder
    else expect(relay.binaryFrames).toBeGreaterThan(0);
    expect(problems).toEqual([]);
    await ctxA.close();
    await ctxB.close();
  });
}

test("the forward link is refused when the relay does not offer the forwarder", async ({
  browser,
}) => {
  const relay = new FakeRelay({ forward: false });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await relay.attach(page, RELAY);
  await page.goto(`/?linkRelay=${encodeURIComponent(RELAY)}`);
  await page.waitForFunction(() => "__postapadLinkTest" in globalThis, undefined, {
    timeout: 30_000,
  });
  // A second peer so the run reaches the link step.
  const ctx2 = await browser.newContext();
  const page2 = await ctx2.newPage();
  await relay.attach(page2, RELAY);
  await page2.goto(`/?linkRelay=${encodeURIComponent(RELAY)}`);
  await page2.waitForFunction(() => "__postapadLinkTest" in globalThis, undefined, {
    timeout: 30_000,
  });
  const run = (p: typeof page, role: "a" | "b") =>
    p.evaluate(
      (o) =>
        (globalThis as unknown as Hook).__postapadLinkTest.run(o).then(
          () => "ok",
          (e: Error) => e.name,
        ),
      { relayUrl: RELAY, room: ROOM, role, mode: "forward" as const },
    );
  const [ra, rb] = await Promise.all([run(page, "a"), run(page2, "b")]);
  expect([ra, rb]).toEqual(["ForwardLinkError", "ForwardLinkError"]);
  await ctx.close();
  await ctx2.close();
});
