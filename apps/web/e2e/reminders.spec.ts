// Reminders (device feature) and recurring tasks: nothing happens while reminders are off, a due fires one
// notification at its time (9:00 for a plain date), the text can be hidden, what came due while closed shows as one
// summary, turning reminders on asks for permission, and checking a "🔁 every week" task adds the next one.
import type { Page } from "@playwright/test";
import { ulid } from "@postapad/core";
import { expect, stampsOff, test } from "./fixtures";
import { seedNotes } from "./support/seed";
import { openSettingsCategory } from "./support/settings";

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
});

const note = (title: string, body: string) =>
  `---\nid: ${ulid()}\ncreated: 2026-01-01T00:00:00Z\npostapad: 1\n---\n# ${title}\n\n${body}\n`;

type Shown = { title: string; body: string }[];
const shown = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as { __shown: Shown }).__shown);

/** A recording Notification (permission "granted") instead of the real one. */
async function fakeNotifications(page: Page, permission: "granted" | "default" = "granted") {
  await page.addInitScript((perm) => {
    const g = globalThis as unknown as Record<string, unknown>;
    g.__shown = [];
    g.__asked = 0;
    class N {
      static permission = perm;
      static requestPermission() {
        (g.__asked as number)++;
        N.permission = "granted";
        return Promise.resolve("granted");
      }
      constructor(title: string, o?: { body?: string }) {
        (g.__shown as unknown[]).push({ title, body: o?.body ?? "" });
      }
    }
    g.Notification = N;
    // Once the page's service worker is registered, delivery goes through its registration instead of `new Notification`.
    if (typeof ServiceWorkerRegistration !== "undefined") {
      ServiceWorkerRegistration.prototype.showNotification = (
        title: string,
        o?: NotificationOptions,
      ) => {
        (g.__shown as unknown[]).push({ title, body: o?.body ?? "" });
        return Promise.resolve();
      };
    }
  }, permission);
}

async function start(
  page: Page,
  texts: string[],
  settings: Record<string, unknown>,
  state?: unknown,
) {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await seedNotes(page, texts);
  await page.evaluate(
    ([s, st]) => {
      localStorage.setItem("postapad:settings", JSON.stringify(s));
      if (st) localStorage.setItem("postapad:reminders", JSON.stringify(st));
    },
    [settings, state ?? null] as const,
  );
  await page.reload();
  await page.getByTestId("note-row").first().waitFor();
  await page.waitForFunction(() =>
    (globalThis as unknown as { __postapadTest: { indexed(): boolean } }).__postapadTest.indexed(),
  );
}

const T0 = new Date("2026-12-08T07:00:00");
/** A date-time (the format always has an offset) at the given local time: the same instant on every machine. */
const local = (day: string, time: string) =>
  new Date(`${day}T${time}`).toISOString().replace(".000Z", "Z");

test("a due fires one notification at its time, with the item text", async ({ page }) => {
  await fakeNotifications(page);
  await page.clock.install({ time: T0 });
  await start(page, [note("Plan", `- [ ] Call Mina 📅 ${local("2026-12-08", "10:00:00")}`)], {
    reminders: true,
  });
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("postapad:reminders")))
    .not.toBeNull();
  await page.clock.fastForward("01:00:00");
  expect(await shown(page)).toEqual([]);
  await page.clock.fastForward("02:30:00");
  await expect.poll(() => shown(page)).toEqual([{ title: "Reminder", body: "Call Mina" }]);
  await page.clock.fastForward("05:00:00");
  expect(await shown(page)).toHaveLength(1);
});

test("a date without a time reminds at 9:00, and the text can be hidden", async ({ page }) => {
  await fakeNotifications(page);
  await page.clock.install({ time: T0 });
  await start(page, [note("Plan", "- [ ] Secret errand 📅 2026-12-08")], {
    reminders: true,
    reminderShowText: false,
  });
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("postapad:reminders")))
    .not.toBeNull();
  await page.clock.fastForward("01:30:00");
  expect(await shown(page)).toEqual([]);
  await page.clock.fastForward("01:00:00");
  await expect.poll(() => shown(page)).toEqual([{ title: "Reminder", body: "Something is due" }]);
});

test("nothing is checked or shown while reminders are off", async ({ page }) => {
  await fakeNotifications(page);
  await page.clock.install({ time: T0 });
  await start(page, [note("Plan", `- [ ] Call Mina 📅 ${local("2026-12-08", "10:00:00")}`)], {});
  await page.clock.fastForward("05:00:00");
  expect(await shown(page)).toEqual([]);
  expect(await page.evaluate(() => localStorage.getItem("postapad:reminders"))).toBeNull();
});

test("what came due while closed shows once, as one summary", async ({ page }) => {
  await fakeNotifications(page);
  await page.clock.install({ time: T0 });
  await start(
    page,
    [
      note(
        "Plan",
        `- [ ] One 📅 ${local("2026-12-07", "10:00:00")}\n- [ ] Two 📅 ${local("2026-12-07", "11:00:00")}\n- [ ] Later 📅 2026-12-20`,
      ),
    ],
    { reminders: true },
    { checkedAt: new Date("2026-12-06T00:00:00").getTime(), notified: {} },
  );
  await expect
    .poll(() => shown(page))
    .toEqual([{ title: "Reminder", body: "2 reminders came due" }]);
});

test("turning reminders on asks for permission", async ({ page }) => {
  await fakeNotifications(page, "default");
  await start(page, [note("Plan", "text")], {});
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await openSettingsCategory(page, "notes");
  expect(await page.evaluate(() => (globalThis as unknown as { __asked: number }).__asked)).toBe(0);
  await page.getByTestId("settings-reminders").check();
  await expect
    .poll(() => page.evaluate(() => (globalThis as unknown as { __asked: number }).__asked))
    .toBe(1);
  await expect(page.getByTestId("settings-reminder-text")).toBeEnabled();
  expect(
    await page.evaluate(
      () => JSON.parse(localStorage.getItem("postapad:settings") ?? "{}").reminders,
    ),
  ).toBe(true);
});

test("checking a recurring task adds the next one above it", async ({ page }) => {
  await stampsOff(page);
  await start(page, [note("Chores", "- [ ] Water plants 🔁 every week 📅 2026-12-10")], {});
  await page.getByTestId("note-row").first().click();
  await page.getByText("Water plants").first().waitFor();
  await page.locator(".cm-content input[type=checkbox], .task-box").first().click();
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const h = (
          globalThis as unknown as {
            __postapadTest: { ids(): string[]; text(id: string): Promise<string> };
          }
        ).__postapadTest;
        for (const id of h.ids()) {
          const t = await h.text(id);
          if (t.includes("Water plants")) return t.slice(t.indexOf("- [")).trim();
        }
        return "";
      }),
    )
    .toBe(
      "- [ ] Water plants 🔁 every week 📅 2026-12-17\n- [x] Water plants 🔁 every week 📅 2026-12-10",
    );
});
