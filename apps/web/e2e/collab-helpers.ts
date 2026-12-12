// Shared steps for the specs that run a live note between two paired browser contexts: start a device against a relay
// (the in-memory one or the real one), pair, share a note live, join, and read both replicas.
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import type { FakeRelay } from "./fake-relay";
import { openSettingsCategory } from "./support/settings";

interface NotesHook {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
  text(id: string): Promise<string>;
}
interface LiveHook {
  hostText(noteId: string): string | null;
  guestText(): string | null;
  guestLive(): boolean;
  holdGuestOutgoing(on: boolean): void;
  hostMode(noteId: string): string | null;
}
interface SessionHook {
  disableDirect(): void;
}
export type Hooks = {
  __postapadTest: NotesHook;
  __postapadLiveTest: LiveHook;
  __postapadSessionTest?: SessionHook;
};

/** Chromium hides local addresses behind mDNS names that two headless contexts cannot always resolve. */
export const WEBRTC_ARGS = { args: ["--disable-features=WebRtcHideLocalIpsWithMdns"] };

export interface Guest {
  ctx: BrowserContext;
  page: Page;
  problems: string[];
}

/** Starts a page whose settings name `relayUrl`; with a `relay` in memory it is routed to it. */
export async function device(
  page: Page,
  relayUrl: string,
  receive: boolean,
  relay?: FakeRelay,
): Promise<void> {
  await page.addInitScript(
    ([url, on]) => {
      try {
        const k = "postapad:settings";
        const cur = JSON.parse(localStorage.getItem(k) ?? "{}") as Record<string, unknown>;
        if (!("share" in cur))
          localStorage.setItem(
            k,
            JSON.stringify({ ...cur, share: { relays: [{ url, enabled: true }], receive: on } }),
          );
      } catch {
        /* no storage in this frame */
      }
    },
    [relayUrl, receive] as const,
  );
  if (relay) await relay.attach(page);
  await page.goto("/");
  await page.waitForFunction(
    () => "__postapadTest" in globalThis && "__postapadLiveTest" in globalThis,
    undefined,
    { timeout: 30_000 },
  );
}

/** The guest device; it listens for shares while the app is open. */
export async function guestDevice(
  browser: Browser,
  relayUrl: string,
  relay?: FakeRelay,
): Promise<Guest> {
  const baseURL = test.info().project.use.baseURL;
  const ctx = await browser.newContext({ baseURL });
  const page = await ctx.newPage();
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(m.text());
  });
  await device(page, relayUrl, true, relay);
  return { ctx, page, problems };
}

async function openSettings(page: Page): Promise<void> {
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("settings-dialog")).toBeVisible();
  await openSettingsCategory(page, "sharing");
}

/** Pairs `a` (shows the code) with `b` (enters it). */
export async function pair(a: Page, b: Page): Promise<void> {
  await openSettings(a);
  await a.getByTestId("pair-open").click();
  await a.getByTestId("pair-opt-show-code").click();
  await a.getByTestId("pair-gate-connect").click();
  await expect(a.getByTestId("pair-code")).toBeVisible();
  const code = (await a.getByTestId("pair-code").textContent())!.trim();

  await openSettings(b);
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

/** Makes a note with `body` (its second line is waited for in the editor) and returns its id. */
export async function newNote(page: Page, body: string): Promise<string> {
  const before = await page.getByTestId("note-row").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  const ids = await page.evaluate(() => (globalThis as unknown as Hooks).__postapadTest.ids());
  const id = ids[ids.length - 1]!;
  await page.evaluate(
    ([i, t]) => (globalThis as unknown as Hooks).__postapadTest.setBody(i!, t!),
    [id, body],
  );
  await expect(page.locator(".editor-host .cm-content")).toContainText(body.split("\n")[1]!);
  return id;
}

/** Notes > Share live…, the given mode, anyone paired, Start. */
export async function shareLive(page: Page, mode: "co-edit" | "exclusive"): Promise<void> {
  await page.getByRole("menuitem", { name: "Notes" }).click();
  await page.getByRole("menuitem", { name: /Share live/ }).click();
  await expect(page.getByTestId("share-live-dialog")).toBeVisible();
  await page.getByTestId(`share-mode-${mode}`).check();
  await page.getByTestId("share-who-link").check();
  await page.getByTestId("share-start").click();
  await expect(page.getByTestId("live-host-strip")).toBeVisible();
}

/** The guest takes the invitation and waits until its replica is live. */
export async function join(page: Page): Promise<void> {
  await expect(page.getByTestId("live-invite")).toBeVisible({ timeout: 45_000 });
  await page.getByTestId("live-join").click();
  await expect(page.getByTestId("live-guest")).toBeVisible();
  await expect
    .poll(
      () => page.evaluate(() => (globalThis as unknown as Hooks).__postapadLiveTest.guestLive()),
      { timeout: 45_000 },
    )
    .toBe(true);
}

export const hostText = (page: Page, id: string) =>
  page.evaluate((i) => (globalThis as unknown as Hooks).__postapadLiveTest.hostText(i), id);
export const guestText = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as Hooks).__postapadLiveTest.guestText());
export const hostEditor = (page: Page) => page.locator(".editor-host .cm-content");
export const guestEditor = (page: Page) =>
  page.getByTestId("live-guest-editor").locator(".cm-content");

export async function typeAtEnd(page: Page, editor: ReturnType<typeof hostEditor>, text: string) {
  await editor.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(text);
}

/** Puts the caret at the start of the first line after the locked front matter (all of it when none is shown). */
export async function caretAtBodyStart(page: Page, editor: ReturnType<typeof hostEditor>) {
  const lines = await editor.locator(".cm-line").allTextContents();
  // The opening fence is drawn empty until the caret is on it, so the header is recognised by its id line.
  const close = lines[1]?.startsWith("id:")
    ? lines.findIndex((l, n) => n > 1 && l.trim() === "---")
    : -1;
  await editor
    .locator(".cm-line")
    .nth(close + 1)
    .click();
  await page.keyboard.press("Home");
}

export async function typeAtStart(page: Page, editor: ReturnType<typeof hostEditor>, text: string) {
  await caretAtBodyStart(page, editor);
  await page.keyboard.type(text);
}
