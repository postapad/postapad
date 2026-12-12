// Sending a note to a paired device while the network misbehaves, through the REAL relay: a seeded WebSocket chaos
// proxy (`postapad chaos-proxy`, built by scripts/e2e/relay.mjs --with-chaos) sits between both browsers and the
// relay, a page is reloaded in the middle of a transfer, and a context goes offline and back. Whatever happens, the
// note must arrive byte for byte, be offered exactly once, be imported once, and leave the sender's copy alone.
// Pairing runs straight against the relay (the pairing code is short-lived); the browsers are pointed at the proxy
// afterwards. Every run uses a fixed seed; a failure prints the seed and the command that replays it.
// Runs from its own config (playwright.relay.config.ts), which builds and starts the relay:
//   npx playwright test -c playwright.relay.config.ts share-chaos
// Replay one case with other seeds:  E2E_CHAOS_SEEDS=7,8 npx playwright test -c playwright.relay.config.ts share-chaos -g "<title>"
// No assertion depends on wall-clock time; every wait is on a state, and the timeouts are only a ceiling.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { openSettingsCategory } from "./support/settings";

// Chromium hides local addresses behind mDNS names that two contexts of a headless browser cannot always resolve.
test.use({ launchOptions: { args: ["--disable-features=WebRtcHideLocalIpsWithMdns"] } });

const RELAY_PORT = process.env.E2E_RELAY_PORT ?? "6173";
const RELAY_URL = `ws://127.0.0.1:${RELAY_PORT}/`;
const CHAOS_BIN = process.env.E2E_CHAOS_BIN ?? "";
const ATTACHMENT = 200_000;
/** How long a send may take to end, as a ceiling (nothing asserts that it takes this long). */
const SEND_WAIT_MS = 360_000;

/**
 * The ceiling for a send under the "standard" profile (crates/postapad-chaos profile.rs): the payload at the capped
 * bandwidth, stretched by the share of time the link is up, plus the one long outage, plus room for six recoveries
 * (each can wait out a relink delay, a session retry delay and an open timeout, 60 s apiece at most in practice).
 */
const STANDARD = {
  bandwidthBps: 256_000,
  upMs: [3_000, 15_000],
  downMs: [500, 10_000],
  outageMs: 90_000,
};
function standardSendWaitMs(): number {
  const mid = (r: number[]) => (r[0]! + r[1]!) / 2;
  const up = mid(STANDARD.upMs) / (mid(STANDARD.upMs) + mid(STANDARD.downMs));
  const transferMs = ((ATTACHMENT * 8) / STANDARD.bandwidthBps) * 1000;
  return Math.ceil(STANDARD.outageMs + transferMs / up + 6 * 60_000);
}

interface NotesHook {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
  text(id: string): Promise<string>;
}
interface SessionHook {
  disableDirect(): void;
  addAttachment(noteId: string, name: string, size: number): Promise<void>;
  stallAfter(n: number | null): void;
  stalled(): boolean;
  transfers(): Promise<{ tid: string; state: string; chunks: number }[]>;
  state(): string;
}
type Hooks = { __postapadTest: NotesHook; __postapadSessionTest: SessionHook };

/** The seeds of a case: the fixed defaults, or E2E_CHAOS_SEEDS to replay others. */
function seeds(defaults: number[]): number[] {
  const env = process.env.E2E_CHAOS_SEEDS;
  if (!env) return defaults;
  return env
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n >= 0);
}

interface Proxy {
  url: string;
  stop(): Promise<void>;
}

/** Starts `postapad chaos-proxy` in front of the relay. `profile` is a preset name or a JSON config (object). */
async function startProxy(seed: number, profile: string | Record<string, unknown>): Promise<Proxy> {
  expect(CHAOS_BIN, "E2E_CHAOS_BIN (set by playwright.relay.config.ts)").not.toBe("");
  const dir = mkdtempSync(join(tmpdir(), "postapad-chaos-e2e-"));
  const args = [
    "chaos-proxy",
    "--listen",
    "127.0.0.1:0",
    "--upstream",
    `ws://127.0.0.1:${RELAY_PORT}`,
  ];
  args.push("--seed", String(seed));
  if (typeof profile === "string") args.push("--profile", profile);
  else {
    const file = join(dir, "profile.json");
    writeFileSync(file, JSON.stringify(profile));
    args.push("--config", file);
  }
  const child: ChildProcess = spawn(CHAOS_BIN, args, { stdio: ["ignore", "pipe", "inherit"] });
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  const port = await new Promise<number>((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(
      () => reject(new Error("the chaos proxy printed no address in 30 s")),
      30_000,
    );
    child.once("exit", () => reject(new Error("the chaos proxy exited before it listened")));
    child.stdout!.on("data", (d: Buffer) => {
      buf += d.toString();
      const m = /listening on \S+:(\d+)/.exec(buf);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
  });
  return {
    url: `ws://127.0.0.1:${port}/`,
    async stop() {
      if (!exited) {
        const done = new Promise((r) => child.once("exit", r));
        child.kill();
        await done;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Records, across reloads of this tab, what the page showed: offers, progress values and path badges. */
async function watch(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const KEY = "__chaosWatch";
    const read = (): { offers: number; progress: number[]; paths: string[] } => {
      try {
        return JSON.parse(sessionStorage.getItem(KEY) ?? "") as ReturnType<typeof read>;
      } catch {
        return { offers: 0, progress: [], paths: [] };
      }
    };
    const write = (w: ReturnType<typeof read>): void => {
      try {
        sessionStorage.setItem(KEY, JSON.stringify(w));
      } catch {
        /* no storage */
      }
    };
    const look = (): void => {
      const w = read();
      for (const p of document.querySelectorAll("progress.session-progress")) {
        const raw = p.getAttribute("value");
        if (raw === null) continue;
        const v = Number(raw);
        if (w.progress[w.progress.length - 1] !== v && w.progress.length < 5000) w.progress.push(v);
      }
      for (const el of document.querySelectorAll("[data-path]")) {
        const v = el.getAttribute("data-path");
        if (v && w.paths[w.paths.length - 1] !== v) w.paths.push(v);
      }
      write(w);
    };
    const start = (): void => {
      new MutationObserver((records) => {
        const sel = '[data-testid^="receive-offer-"]';
        let added = 0;
        for (const r of records)
          for (const n of r.addedNodes)
            if (n instanceof Element)
              added += (n.matches(sel) ? 1 : 0) + n.querySelectorAll(sel).length;
        if (added > 0) {
          const w = read();
          w.offers += added;
          write(w);
        }
        look();
      }).observe(document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["value", "data-path"],
      });
    };
    if (document.documentElement) start();
    else document.addEventListener("DOMContentLoaded", start, { once: true });
  });
}

const seen = (page: Page) =>
  page.evaluate(() => {
    try {
      return JSON.parse(sessionStorage.getItem("__chaosWatch") ?? "") as {
        offers: number;
        progress: number[];
        paths: string[];
      };
    } catch {
      return { offers: 0, progress: [] as number[], paths: [] as string[] };
    }
  });

/** Starts a page with the real relay in its settings. */
async function boot(page: Page, relayUrl: string): Promise<void> {
  await page.addInitScript((url) => {
    try {
      const k = "postapad:settings";
      const cur = JSON.parse(localStorage.getItem(k) ?? "{}") as Record<string, unknown>;
      if (!("share" in cur))
        localStorage.setItem(
          k,
          JSON.stringify({ ...cur, share: { relays: [{ url, enabled: true }], receive: false } }),
        );
    } catch {
      /* no storage in this frame */
    }
  }, relayUrl);
  await watch(page);
  await page.goto("/");
  await ready(page);
}

async function ready(page: Page): Promise<void> {
  await page.waitForFunction(
    () => "__postapadTest" in globalThis && "__postapadSessionTest" in globalThis,
    undefined,
    { timeout: 30_000 },
  );
}

async function secondDevice(
  browser: Browser,
): Promise<{ ctx: BrowserContext; page: Page; problems: string[] }> {
  const baseURL = test.info().project.use.baseURL;
  const ctx = await browser.newContext({ baseURL });
  const page = await ctx.newPage();
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(m.text());
  });
  await boot(page, RELAY_URL);
  return { ctx, page, problems };
}

async function openSettings(page: Page): Promise<void> {
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("settings-dialog")).toBeVisible();
  await openSettingsCategory(page, "sharing");
}

/** Pairs two pages with a code (straight through the relay) and leaves both with no dialog open. */
async function pair(a: Page, b: Page): Promise<void> {
  await openSettings(a);
  await a.getByTestId("share-own-name").fill("Chaos-Sender");
  await a.getByTestId("share-own-name").press("Enter");
  await a.getByTestId("pair-open").click();
  await a.getByTestId("pair-opt-show-code").click();
  await a.getByTestId("pair-gate-connect").click();
  await expect(a.getByTestId("pair-code")).toBeVisible();
  const code = (await a.getByTestId("pair-code").textContent())!.trim();

  await openSettings(b);
  await b.getByTestId("share-own-name").fill("Chaos-Receiver");
  await b.getByTestId("share-own-name").press("Enter");
  await b.getByTestId("pair-open").click();
  await b.getByTestId("pair-opt-enter-code").click();
  await b.getByTestId("pair-gate-connect").click();
  await b.getByTestId("pair-code-input").fill(code);
  await b.getByTestId("pair-code-submit").click();

  for (const p of [a, b]) {
    await expect(p.getByTestId("pair-done")).toBeVisible();
    await p.getByTestId("pair-done-close").click();
    await expect(p.getByTestId("device-item-0")).toBeVisible();
    await p.keyboard.press("Escape");
    await expect(p.getByTestId("settings-dialog")).toBeHidden();
  }
}

/** Points a page at another relay and reloads it (the pairing stays: it lives in IndexedDB). */
async function useRelay(page: Page, url: string): Promise<void> {
  await page.evaluate((u) => {
    const k = "postapad:settings";
    const cur = JSON.parse(localStorage.getItem(k) ?? "{}") as Record<string, unknown>;
    localStorage.setItem(
      k,
      JSON.stringify({ ...cur, share: { relays: [{ url: u, enabled: true }], receive: false } }),
    );
  }, url);
  await page.reload();
  await ready(page);
}

/** Answers "Connect to the relay?" if it is asked (asked once per host and page lifetime, so again after a reload). */
async function connectIfAsked(page: Page): Promise<void> {
  const gate = page.getByTestId("session-gate-connect");
  if (await gate.isVisible()) await gate.click();
}

/**
 * Says yes to every "continue through the relay?" question on these pages for as long as the returned function has
 * not been called. A page that is reloading just misses a tick.
 */
function answerQuestions(pages: Page[]): () => void {
  const timer = setInterval(() => {
    for (const p of pages)
      void p
        .evaluate(() => {
          for (const b of document.querySelectorAll<HTMLElement>(
            '[data-testid^="session-question-yes-"]',
          ))
            b.click();
        })
        .catch(() => undefined);
  }, 400);
  return () => clearInterval(timer);
}

async function newNote(page: Page, body: string): Promise<string> {
  const before = await page.getByTestId("note-row").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  const ids = await page.evaluate(() => (globalThis as unknown as Hooks).__postapadTest.ids());
  const id = ids[ids.length - 1]!;
  await page.evaluate(
    ([i, t]) => (globalThis as unknown as Hooks).__postapadTest.setBody(i!, t!),
    [id, body],
  );
  return id;
}

async function sendAll(page: Page): Promise<void> {
  await page.getByRole("menuitem", { name: "File" }).click();
  await page.getByRole("menuitem", { name: /Share notes/ }).click();
  await expect(page.getByTestId("share-dialog")).toBeVisible();
  await page.getByTestId("share-scope-all").check();
  await page.getByTestId("share-output-device").check();
  await expect(page.getByTestId("share-device-0")).toBeChecked();
  await connectIfAsked(page);
  await expect(page.getByTestId("session-gate")).toHaveCount(0);
  await page.getByTestId("share-dialog-confirm").click();
  await expect(page.getByTestId("share-send")).toBeVisible();
}

async function openReceive(page: Page): Promise<void> {
  await page.getByRole("menuitem", { name: "File" }).click();
  await page.getByRole("menuitem", { name: /Receive from devices/ }).click();
  await expect(page.getByTestId("receive-dialog")).toBeVisible();
  await connectIfAsked(page);
}

const noDirect = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as Hooks).__postapadSessionTest.disableDirect());

interface Setup {
  sender: Page;
  receiver: Page;
  receiverCtx: BrowserContext;
  problems: string[];
  proxy: Proxy;
  noteId: string;
  sentText: string;
  senderIds: string[];
  receiverIdsBefore: string[];
  stopAnswering: () => void;
}

/** Pairs through the relay, switches both pages to a fresh proxy and creates the note to send. */
async function setup(
  page: Page,
  browser: Browser,
  seed: number,
  profile: string | Record<string, unknown>,
  forced: boolean,
): Promise<Setup> {
  const proxy = await startProxy(seed, profile);
  await boot(page, RELAY_URL);
  const b = await secondDevice(browser);
  page.on("pageerror", (e) => b.problems.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error") b.problems.push(m.text());
  });
  await pair(page, b.page);
  await useRelay(page, proxy.url);
  await useRelay(b.page, proxy.url);
  if (forced) for (const p of [page, b.page]) await noDirect(p);

  const noteId = await newNote(page, `# Chaos note ${seed}\nthe quick brown fox 본문 ${seed}\n`);
  await page.evaluate(
    ([i, n, size]) =>
      (globalThis as unknown as Hooks).__postapadSessionTest.addAttachment(
        i as string,
        n as string,
        size as number,
      ),
    [noteId, `chaos-${seed}.bin`, ATTACHMENT] as const,
  );
  const sentText = await page.evaluate(
    (i) => (globalThis as unknown as Hooks).__postapadTest.text(i),
    noteId,
  );
  const senderIds = await page.evaluate(() =>
    (globalThis as unknown as Hooks).__postapadTest.ids(),
  );
  const receiverIdsBefore = await b.page.evaluate(() =>
    (globalThis as unknown as Hooks).__postapadTest.ids(),
  );
  expect(receiverIdsBefore).not.toContain(noteId);
  return {
    sender: page,
    receiver: b.page,
    receiverCtx: b.ctx,
    problems: b.problems,
    proxy,
    noteId,
    sentText,
    senderIds,
    receiverIdsBefore,
    stopAnswering: answerQuestions([page, b.page]),
  };
}

/** Accepts the one offer, which must show up exactly once. */
async function acceptOffer(s: Setup): Promise<void> {
  await expect
    .poll(
      async () => {
        if (await s.receiver.getByTestId("receive-offer-0").isVisible()) return "offer";
        const el = s.sender.getByTestId("share-send");
        return (await el.getAttribute("data-status")) === "failed"
          ? `the send failed before an offer: ${await el.innerText()}`
          : "waiting";
      },
      { timeout: 240_000 },
    )
    .toBe("offer");
  await s.receiver.getByTestId("receive-accept-0").click();
}

/** The common ending: done on the sender, inbox on the receiver, import once, then every rule of the pass criteria. */
async function finish(s: Setup, sendWaitMs = SEND_WAIT_MS): Promise<void> {
  // A failed send is final: say what the sender showed instead of waiting out the timeout.
  const sendEl = s.sender.getByTestId("share-send");
  try {
    await expect
      .poll(async () => (await sendEl.getAttribute("data-status")) ?? "", { timeout: sendWaitMs })
      .toMatch(/^(done|failed)$/);
  } catch (e) {
    // Say where both ends stood, so a stuck send can be told from a slow one.
    const look = async (p: Page) =>
      p
        .evaluate(async () => {
          const h = (globalThis as unknown as Hooks).__postapadSessionTest;
          return {
            transfers: await h.transfers(),
            state: h.state().slice(0, 1500),
            progress: document.querySelector("progress.session-progress")?.getAttribute("value"),
            text: document.querySelector('[data-testid="share-send"]')?.textContent,
            status: document.querySelector('[data-testid="receive-status"]')?.textContent,
          };
        })
        .catch((err: unknown) => String(err));
    throw new Error(
      `the send did not end: sender ${JSON.stringify(await look(s.sender))}; receiver ${JSON.stringify(await look(s.receiver))}`,
      { cause: e },
    );
  }
  expect(
    await sendEl.getAttribute("data-status"),
    `the send ended as: ${await sendEl.innerText()}`,
  ).toBe("done");
  await expect(s.receiver.getByTestId("inbox-item-0")).toBeVisible({ timeout: 120_000 });
  await expect(s.receiver.getByTestId("inbox-list").locator("li")).toHaveCount(1);
  await s.receiver.getByTestId("inbox-import-0").click();
  await expect(s.receiver.getByTestId("receive-status")).toContainText("imported");

  // Byte-identical, once, nothing else created.
  const got = await s.receiver.evaluate(
    (i) => (globalThis as unknown as Hooks).__postapadTest.text(i),
    s.noteId,
  );
  expect(got, "received note differs from the sent one").toBe(s.sentText);
  const idsAfter = await s.receiver.evaluate(() =>
    (globalThis as unknown as Hooks).__postapadTest.ids(),
  );
  expect(
    idsAfter.filter((i) => i === s.noteId),
    "note imported more than once",
  ).toHaveLength(1);
  expect(idsAfter, "extra notes appeared").toHaveLength(s.receiverIdsBefore.length + 1);
  await expect(s.receiver.getByTestId("inbox-empty")).toBeVisible();

  // The sender still has exactly what it had.
  expect(
    await s.sender.evaluate(
      (i) => (globalThis as unknown as Hooks).__postapadTest.text(i),
      s.noteId,
    ),
  ).toBe(s.sentText);
  expect(
    await s.sender.evaluate(() => (globalThis as unknown as Hooks).__postapadTest.ids()),
  ).toEqual(s.senderIds);

  // One offer for the one transfer (a resume after a reload is not asked again), sane progress and path badges (a cut link shows "connecting" until it is back).
  const r = await seen(s.receiver);
  expect(r.offers, "offers shown on the receiver").toBe(1);
  const w = await seen(s.sender);
  for (const v of [...r.progress, ...w.progress]) {
    expect(v).toBeGreaterThanOrEqual(0);
    expect(v).toBeLessThanOrEqual(100);
  }
  for (const p of [...r.paths, ...w.paths])
    expect(["direct", "relayed", "connecting"]).toContain(p);
  // The proxy cuts the sockets on purpose, so the browser logs failed WebSocket connections; anything else is a problem.
  expect(s.problems.filter((p) => !/^WebSocket connection to .* failed/.test(p))).toEqual([]);
}

/** Runs `body`; on failure prints the seed and how to replay it, then rethrows. */
async function replayable(
  name: string,
  seed: number,
  s: () => Setup | undefined,
  body: () => Promise<void>,
): Promise<void> {
  try {
    await body();
  } catch (e) {
    console.error(
      `\nchaos case "${name}" failed with seed ${seed}.\nReplay: cd apps/web && E2E_CHAOS_SEEDS=${seed} npx playwright test -c playwright.relay.config.ts share-chaos -g ${JSON.stringify(name)}\n`,
    );
    throw e;
  } finally {
    const x = s();
    x?.stopAnswering();
    await x?.receiverCtx.close().catch(() => undefined);
    await x?.proxy.stop().catch(() => undefined);
  }
}

test.describe("sending between paired devices through the chaos proxy", () => {
  test.describe.configure({ mode: "serial" });
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== "chromium", "Chromium only");
    // Cut sockets show up as console errors on both pages; finish() checks everything else.
    test.info().annotations.push({ type: "problems-allowed" });
  });

  for (const seed of seeds([11, 23])) {
    const name = `flaky connection cuts, forced relay path, seed ${seed}`;
    test(name, async ({ page, browser }) => {
      test.setTimeout(480_000);
      let s: Setup | undefined;
      await replayable(
        name,
        seed,
        () => s,
        async () => {
          s = await setup(page, browser, seed, "flaky", true);
          await openReceive(s.receiver);
          await sendAll(s.sender);
          await acceptOffer(s);
          await finish(s);
        },
      );
    });
  }

  for (const seed of seeds([37])) {
    const name = `receiver reloads mid-transfer and resumes, seed ${seed}`;
    test(name, async ({ page, browser }) => {
      test.setTimeout(480_000);
      let s: Setup | undefined;
      await replayable(
        name,
        seed,
        () => s,
        async () => {
          s = await setup(page, browser, seed, "flaky", true);
          // Hold the receiver's chunk writes after a few chunks: the transfer is then certainly in the middle.
          await s.receiver.evaluate(() =>
            (globalThis as unknown as Hooks).__postapadSessionTest.stallAfter(3),
          );
          await openReceive(s.receiver);
          await sendAll(s.sender);
          await acceptOffer(s);
          await expect
            .poll(
              () =>
                s!.receiver.evaluate(() =>
                  (globalThis as unknown as Hooks).__postapadSessionTest.stalled(),
                ),
              {
                timeout: 240_000,
              },
            )
            .toBe(true);
          const partial = await s.receiver.evaluate(() =>
            (globalThis as unknown as Hooks).__postapadSessionTest.transfers(),
          );
          expect(partial.map((t) => t.state)).toEqual(["receiving"]);

          await s.receiver.reload();
          await ready(s.receiver);
          await noDirect(s.receiver);
          // The partial survived the reload.
          const kept = await s.receiver.evaluate(() =>
            (globalThis as unknown as Hooks).__postapadSessionTest.transfers(),
          );
          expect(kept).toHaveLength(1);
          expect(kept[0]!.chunks).toBeGreaterThanOrEqual(1);
          await openReceive(s.receiver);
          await finish(s);
        },
      );
    });
  }

  for (const seed of seeds([41])) {
    const name = `receiver goes offline mid-transfer and comes back, seed ${seed}`;
    test(name, async ({ page, browser }) => {
      test.setTimeout(480_000);
      let s: Setup | undefined;
      // A slow link keeps the transfer going long enough to interrupt it; no other faults of its own.
      await replayable(
        name,
        seed,
        () => s,
        async () => {
          s = await setup(page, browser, seed, { base: "clean", bandwidth_bps: 400_000 }, true);
          await openReceive(s.receiver);
          await sendAll(s.sender);
          await acceptOffer(s);
          await expect
            .poll(
              async () =>
                (
                  await s!.receiver.evaluate(() =>
                    (globalThis as unknown as Hooks).__postapadSessionTest.transfers(),
                  )
                ).some((t) => t.chunks >= 3),
              { timeout: 240_000 },
            )
            .toBe(true);
          await s.receiverCtx.setOffline(true);
          // Long enough for both ends to notice (a fixed pause is the outage itself, not a correctness wait).
          await s.receiver.waitForTimeout(4_000);
          await s.receiverCtx.setOffline(false);
          await finish(s);
        },
      );
    });
  }

  for (const seed of seeds([53])) {
    const name = `standard chaos profile (loss, duplicates, reorder, cuts, one long outage), seed ${seed}`;
    test(name, async ({ page, browser }) => {
      test.setTimeout(900_000);
      let s: Setup | undefined;
      await replayable(
        name,
        seed,
        () => s,
        async () => {
          s = await setup(page, browser, seed, "standard", true);
          await openReceive(s.receiver);
          await sendAll(s.sender);
          await acceptOffer(s);
          await finish(s, standardSendWaitMs());
        },
      );
    });
  }
});
