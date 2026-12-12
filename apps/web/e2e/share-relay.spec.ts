// Pair two browser contexts through the REAL native relay, send notes to the paired device (through the direct WebRTC
// path and through the forced relay forwarder), and then prove the relay saw no plaintext: the relay is a build that
// writes every frame it receives or sends to a file (scripts/e2e/relay.mjs), and none of the note text, title,
// device label, attachment name, attachment bytes or pairing code may appear in it, in any common encoding (Base45
// included, the encoding of the QR transfer).
// Runs from its own config (playwright.relay.config.ts), which builds and starts the relay:
//   npx playwright test -c playwright.relay.config.ts
import { readFileSync } from "node:fs";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { byteSpellings, findAny, findBytes, spellings } from "./relay-canary";
import { openSettingsCategory } from "./support/settings";

// Chromium hides local addresses behind mDNS names that two contexts of a headless browser cannot always resolve.
test.use({ launchOptions: { args: ["--disable-features=WebRtcHideLocalIpsWithMdns"] } });

const RELAY_URL = `ws://127.0.0.1:${process.env.E2E_RELAY_PORT ?? "6173"}/`;
const LOG = process.env.E2E_RELAY_LOG ?? "";
const ATTACHMENT = 400_000;

interface NotesHook {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
  text(id: string): Promise<string>;
}
interface SessionHook {
  disableDirect(): void;
  addAttachment(noteId: string, name: string, size: number): Promise<number[][]>;
}
type Hooks = { __postapadTest: NotesHook; __postapadSessionTest: SessionHook };

/** What the relay must never see, per run. */
interface Canaries {
  title: string;
  body: string;
  label: string;
  file: string;
}
const seenCanaries: Canaries[] = [];
const secretsSeen: string[] = [];
/** Slices of the plaintext attachment bytes of every run. */
const bytesSeen: Buffer[] = [];

/** The recorded relay traffic. */
function frames(): Buffer {
  return readFileSync(LOG);
}

test("the detector finds a canary in every spelling it claims to check", () => {
  const canary = "Quokka-Label-0000 라벨";
  for (const sp of spellings(canary)) {
    const buf = Buffer.concat([
      Buffer.from('{"t":"signal","body":"zz'),
      sp.bytes,
      Buffer.from('zz"'),
    ]);
    expect(findAny(buf, [canary]).length, sp.name).toBeGreaterThan(0);
  }
  // Base64 of the canary in the middle of other bytes, at each of the three alignments.
  for (const shift of [0, 1, 2, 3, 4, 5]) {
    const raw = Buffer.concat([
      Buffer.alloc(shift, 0x7a),
      Buffer.from(canary),
      Buffer.from("tail"),
    ]);
    for (const kind of ["base64", "base64url"] as const)
      expect(findAny(Buffer.from(raw.toString(kind)), [canary]), `${kind} at ${shift}`).not.toEqual(
        [],
      );
  }
  // Base45 of the canary in the middle of other bytes, at both alignments.
  const base45 = (b: Buffer) =>
    Array.from({ length: Math.ceil(b.length / 2) }, (_, i) => {
      const A = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";
      const pair = b.length > 2 * i + 1;
      const n = pair ? b[2 * i]! * 256 + b[2 * i + 1]! : b[2 * i]!;
      return pair
        ? A[n % 45]! + A[Math.floor(n / 45) % 45]! + A[Math.floor(n / 2025)]!
        : A[n % 45]! + A[Math.floor(n / 45)]!;
    }).join("");
  for (const shift of [0, 1, 2, 3]) {
    const raw = Buffer.concat([
      Buffer.alloc(shift, 0x7a),
      Buffer.from(canary),
      Buffer.from("tail"),
    ]);
    const hits = findAny(Buffer.from(base45(raw)), [canary]);
    expect(
      hits.some((h) => h.includes("base45")),
      `base45 at ${String(shift)}`,
    ).toBe(true);
  }
  // Attachment bytes: raw and in every text spelling, at any offset.
  const bytes = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 73 + 11) & 0xff));
  for (const sp of byteSpellings(bytes)) {
    const buf = Buffer.concat([Buffer.from("zz"), sp.bytes, Buffer.from("zz")]);
    expect(findBytes(buf, [bytes]).length, sp.name).toBeGreaterThan(0);
  }
  for (const shift of [0, 1, 2]) {
    const raw = Buffer.concat([Buffer.alloc(shift, 0x7a), bytes, Buffer.from("tail")]);
    for (const text of [raw.toString("base64"), raw.toString("base64url"), base45(raw)])
      expect(findBytes(Buffer.from(text), [bytes]), `${text} at ${String(shift)}`).not.toEqual([]);
  }
  expect(findAny(Buffer.from("nothing here"), [canary])).toEqual([]);
  expect(findBytes(Buffer.from("nothing here"), [bytes])).toEqual([]);
});

/** Starts a page with the real relay in its settings. */
async function device(page: Page): Promise<void> {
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
  }, RELAY_URL);
  await page.goto("/");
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
  await device(page);
  return { ctx, page, problems };
}

async function openSettings(page: Page): Promise<void> {
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("settings-dialog")).toBeVisible();
  await openSettingsCategory(page, "sharing");
}

/** Pairs two pages with a code and leaves both with no dialog open. Returns the code as shown. */
async function pair(a: Page, b: Page, labels: [string, string]): Promise<string> {
  await openSettings(a);
  await a.getByTestId("share-own-name").fill(labels[0]);
  await a.getByTestId("share-own-name").press("Enter");
  await a.getByTestId("pair-open").click();
  await a.getByTestId("pair-opt-show-code").click();
  await a.getByTestId("pair-gate-connect").click();
  await expect(a.getByTestId("pair-code")).toBeVisible();
  const code = (await a.getByTestId("pair-code").textContent())!.trim();

  await openSettings(b);
  await b.getByTestId("share-own-name").fill(labels[1]);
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
  return code;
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
  await expect(page.getByTestId("session-gate")).toHaveCount(0);
  await page.getByTestId("share-dialog-confirm").click();
  await expect(page.getByTestId("share-send")).toBeVisible();
}

async function openReceive(page: Page): Promise<void> {
  await page.getByRole("menuitem", { name: "File" }).click();
  await page.getByRole("menuitem", { name: /Receive from devices/ }).click();
  await expect(page.getByTestId("receive-dialog")).toBeVisible();
}

/** Remembers every value the sender's path badge shows, so a fast transfer cannot slip past the assertion. */
async function watchPath(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = globalThis as unknown as { __paths: string[] };
    w.__paths = [];
    const look = (): void => {
      const el = document.querySelector('[data-testid="share-send-path"]');
      const v = el?.getAttribute("data-path");
      if (v && w.__paths[w.__paths.length - 1] !== v) w.__paths.push(v);
    };
    new MutationObserver(look).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-path"],
    });
    look();
  });
}

const paths = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as { __paths: string[] }).__paths);

/** One run: pair, send a note with an attachment, receive and import it, then check the recorded relay traffic. */
async function run(
  page: Page,
  browser: Browser,
  tag: string,
  mode: "direct" | "forwarded",
): Promise<void> {
  const c: Canaries = {
    title: `Zebra-Title-${tag} 카나리아제목`,
    body: `Walrus-Body-${tag}: the quick brown fox 본문-카나리아-${tag}`,
    label: `Quokka-Label-${tag} 라벨`,
    file: `canary-attach-${tag}-파일.bin`,
  };
  seenCanaries.push(c);

  await device(page);
  const b = await secondDevice(browser);
  const code = await pair(page, b.page, [c.label, `Other-Device-${tag}`]);
  const secrets = [code, code.replace(/^\d+-/, ""), code.replace(/^\d+-/, "").replace(" ", "")];
  secretsSeen.push(...secrets.slice(1));

  if (mode === "forwarded")
    for (const p of [page, b.page])
      await p.evaluate(() =>
        (globalThis as unknown as Hooks).__postapadSessionTest.disableDirect(),
      );

  const id = await newNote(page, `# ${c.title}\n${c.body}\n`);
  const slices = await page.evaluate(
    ([i, n, size]) =>
      (globalThis as unknown as Hooks).__postapadSessionTest.addAttachment(
        i as string,
        n as string,
        size as number,
      ),
    [id, c.file, ATTACHMENT] as const,
  );
  const attached = slices.map((b) => Buffer.from(b));
  expect(attached.map((b) => b.length)).toEqual([32, 32, 32]);
  bytesSeen.push(...attached);
  const sentText = await page.evaluate(
    (i) => (globalThis as unknown as Hooks).__postapadTest.text(i),
    id,
  );
  const before = frames().length;

  await openReceive(b.page);
  await watchPath(page);
  await sendAll(page);

  if (mode === "forwarded") {
    // Each side is asked once whether to continue through the relay. The device that initiates asks first and the
    // other is asked once that one agreed, so answer each side whenever its question shows up.
    await Promise.all(
      [page, b.page].map(async (p) => {
        await expect(p.getByTestId("session-question-0")).toBeVisible({ timeout: 45_000 });
        await p.getByTestId("session-question-yes-0").click();
      }),
    );
  }
  await expect(b.page.getByTestId("receive-offer-0")).toBeVisible({ timeout: 60_000 });
  await b.page.getByTestId("receive-accept-0").click();
  await expect(page.getByTestId("share-send")).toHaveAttribute("data-status", "done", {
    timeout: 90_000,
  });

  // It arrives intact on the other device.
  await expect(b.page.getByTestId("inbox-item-0")).toBeVisible();
  await b.page.getByTestId("inbox-import-0").click();
  await expect(b.page.getByTestId("receive-status")).toContainText("imported");
  const got = await b.page.evaluate(
    (i) => (globalThis as unknown as Hooks).__postapadTest.text(i),
    id,
  );
  expect(got).toBe(sentText);

  // Which way did it go? The badge says, and so does the relay: a forwarded run puts the whole attachment through it.
  const seen = await paths(page);
  const carried = frames().length - before;
  if (mode === "direct") {
    expect(seen).toContain("direct");
    expect(seen).not.toContain("relayed");
    expect(carried).toBeLessThan(ATTACHMENT / 2);
  } else {
    expect(seen).toContain("relayed");
    expect(carried).toBeGreaterThan(ATTACHMENT);
  }

  // The relay saw nothing readable, and never the pairing code.
  const log = frames();
  expect(log.length).toBeGreaterThan(0);
  expect(log.includes(Buffer.from('"t":"hello"'))).toBe(true); // the recording works at all
  const needles = [c.title, c.body, c.label, c.file, `Other-Device-${tag}`];
  expect(findAny(log, needles)).toEqual([]);
  expect(findAny(log, secrets.slice(1))).toEqual([]);
  expect(findBytes(log, attached)).toEqual([]);
  expect(b.problems).toEqual([]);
  await b.ctx.close();
}

test.describe("through the real relay", () => {
  test.describe.configure({ mode: "serial" });
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== "chromium", "Chromium only");
    expect(LOG, "E2E_RELAY_LOG (set by playwright.relay.config.ts)").not.toBe("");
  });

  test("pair, send and receive over the direct WebRTC path; the relay sees no plaintext", async ({
    page,
    browser,
  }) => {
    test.setTimeout(150_000);
    await run(page, browser, "1d71", "direct");
  });

  test("pair, send and receive over the forced forwarder path; the relay sees no plaintext", async ({
    page,
    browser,
  }) => {
    test.setTimeout(150_000);
    await run(page, browser, "2f58", "forwarded");
  });

  test("after both runs, nothing from either run is in the recorded traffic", () => {
    expect(seenCanaries).toHaveLength(2);
    const log = frames();
    const needles = seenCanaries.flatMap((c) => [c.title, c.body, c.label, c.file]);
    expect(findAny(log, needles)).toEqual([]);
    expect(findAny(log, secretsSeen)).toEqual([]);
    expect(findBytes(log, bytesSeen)).toEqual([]);
  });
});
