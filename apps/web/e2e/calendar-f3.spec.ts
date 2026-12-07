// Follow-ups of the dates feature: due badges and the due sort in the sidebar, the overdue count in the views nav,
// the calendar's week view, keyboard navigation and drag to reschedule, label-aware due: search, and Korean
// composition next to a date chip and a resolve-stamp chip.
import type { CDPSession, Page } from "@playwright/test";
import { ulid } from "@postapad/core";
import { expect, stampsOff, test } from "./fixtures";
import { seedNotes } from "./support/seed";

const pad = (n: number) => String(n).padStart(2, "0");
const fmt = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const day = (offset: number): string => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return fmt(d);
};
const note = (title: string, body: string, extra = "") =>
  `---\nid: ${ulid()}\ncreated: 2026-01-01T00:00:00Z\n${extra}postapad: 1\n---\n# ${title}\n\n${body}\n`;

/** The stored text of the note whose text contains `needle`. */
const storedWith = (page: Page, needle: string) =>
  page.evaluate(async (n) => {
    const h = (
      globalThis as unknown as {
        __postapadTest: { ids(): string[]; text(id: string): Promise<string> };
      }
    ).__postapadTest;
    for (const id of h.ids()) {
      const text = await h.text(id);
      if (text.includes(n)) return text;
    }
    return "";
  }, needle);

async function seed(page: Page, texts: string[]) {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await seedNotes(page, texts);
  await page.reload();
  await page.getByTestId("note-row").first().waitFor();
  await page.waitForFunction(() =>
    (globalThis as unknown as { __postapadTest: { indexed(): boolean } }).__postapadTest.indexed(),
  );
}

test.describe("sidebar and views nav", () => {
  test.beforeEach(async ({ page }) => {
    await seed(page, [
      note("Alpha", "no dates"),
      note("Late note", "text", "due: 2020-03-01\n"),
      note("Soon task", `- [ ] later 📅 ${day(5)}`),
      note("Late task", "- [ ] pay 📅 2020-02-01\n- [x] done 📅 2020-01-01 ✅ 2020-01-01"),
    ]);
  });

  test("a due badge on the row, overdue in red, and the sort by due date", async ({ page }) => {
    const row = (title: string) =>
      page.getByTestId("note-row").filter({ has: page.getByText(title, { exact: true }) });
    await expect(row("Late note").getByTestId("note-due")).toHaveAttribute("data-overdue", "true");
    await expect(row("Late task").getByTestId("note-due")).toHaveAttribute("data-overdue", "true");
    const soon = row("Soon task").getByTestId("note-due");
    await expect(soon).toBeVisible();
    await expect(soon).not.toHaveAttribute("data-overdue", "true");
    await expect(row("Alpha").getByTestId("note-due")).toHaveCount(0);

    await page.getByTestId("note-sort").selectOption("due");
    await expect(page.getByTestId("note-title")).toHaveText([
      "Late task",
      "Late note",
      "Soon task",
      "Alpha",
    ]);
  });

  test("the views nav shows how many items are overdue", async ({ page }) => {
    // The count sits on Due; Calendar only carries a dot.
    await expect(page.getByTestId("overdue-dot-calendar")).toBeVisible();
    await expect(page.getByTestId("overdue-badge-due")).toContainText("2");
  });
});

test.describe("calendar", () => {
  const target = day(1).slice(0, 7) === day(0).slice(0, 7) ? day(1) : day(-1);
  test.beforeEach(async ({ page }) => {
    await seed(page, [note("Chores", `- [ ] water plants 📅 ${day(0)}`)]);
    await page.getByTestId("calendar-toggle").click();
    await expect(page.getByTestId("calendar-view")).toBeVisible();
  });

  test("the week view shows seven days and steps by a week", async ({ page }) => {
    const month = await page.getByTestId("cal-day").count();
    expect(month).toBeGreaterThanOrEqual(28);
    await page.getByTestId("cal-mode-week").click();
    await expect(page.getByTestId("cal-day")).toHaveCount(7);
    await expect(
      page.locator(`[data-testid=cal-day][data-day="${day(0)}"]`).getByTestId("cal-item"),
    ).toHaveCount(1);
    const first = await page.getByTestId("cal-day").first().getAttribute("data-day");
    await page.getByTestId("cal-next").click();
    await expect(page.getByTestId("cal-day").first()).not.toHaveAttribute("data-day", first!);
    await page.getByTestId("cal-mode-month").click();
    await expect(page.getByTestId("cal-day")).toHaveCount(month);
  });

  test("arrow keys move the day, Page keys the month, Enter opens the day's list", async ({
    page,
  }) => {
    const today = page.locator(`[data-testid=cal-day][data-day="${day(0)}"]`);
    await today.getByTestId("cal-pick").focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.locator(`[data-testid=cal-day][data-day="${day(1)}"]`)).toHaveAttribute(
      "data-picked",
      "true",
    );
    await page.keyboard.press("ArrowLeft");
    await expect(today).toHaveAttribute("data-picked", "true");
    await expect(today.getByTestId("cal-pick")).toBeFocused();
    const month = await page.getByTestId("cal-month").textContent();
    await page.keyboard.press("PageDown");
    await expect(page.getByTestId("cal-month")).not.toHaveText(month!);
    await page.keyboard.press("PageUp");
    await expect(page.getByTestId("cal-month")).toHaveText(month!);
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("cal-day-list").getByTestId("cal-open")).toBeFocused();
  });

  test("dragging an item to another day moves its due, and Undo puts it back", async ({
    page,
    browserName,
  }) => {
    // Playwright's WebKit does not run the native drag-and-drop sequence (same as the group tree drag spec).
    test.skip(browserName === "webkit", "native drag and drop is not simulated in WebKit");
    const from = page
      .locator(`[data-testid=cal-day][data-day="${day(0)}"]`)
      .getByTestId("cal-item");
    const to = page.locator(`[data-testid=cal-day][data-day="${target}"]`);
    await from.dragTo(to);
    await expect
      .poll(() => storedWith(page, "water plants"))
      .toContain(`water plants 📅 ${target}`);
    await expect(to.getByTestId("cal-item")).toHaveCount(1);
    await page.getByRole("button", { name: "Undo" }).click();
    await expect
      .poll(() => storedWith(page, "water plants"))
      .toContain(`water plants 📅 ${day(0)}`);
  });
});

test("due: search reads the label set: open labelled lines match, resolved and unknown brackets do not", async ({
  page,
}) => {
  await seed(page, [
    note("Open label", "[긴급] pay 📅 2020-02-01"),
    note("Resolved label", "~~[긴급]~~ paid 📅 2020-02-01"),
    note("Not a label", "[zzz] pay 📅 2020-02-01"),
  ]);
  await page.getByTestId("note-search").fill("due:overdue");
  await expect(page.getByTestId("note-title")).toHaveText(["Open label"]);
  await page.getByTestId("note-search").fill("has:due");
  await expect(page.getByTestId("note-title")).toHaveCount(2);
});

// Korean composition right before / after a date chip and a resolve-stamp chip must keep every syllable once.
interface Hook {
  getValue(): string;
  setValue(text: string): void;
  setSelection(from: number, to?: number): void;
}
const ed = <T>(page: Page, fn: (h: Hook, a: unknown) => T, arg?: unknown) =>
  page.evaluate(
    ([src, a]) =>
      new Function("h", "a", `return (${src})(h, a)`)(
        (window as unknown as { __postapadEditor: Hook }).__postapadEditor,
        a,
      ) as T,
    [fn.toString(), arg] as [string, unknown],
  );
const content = (page: Page) => page.locator(".editor-host .cm-content");
const STEPS = ["ㅎ", "하", "한", "한ㄱ", "한그", "한글"] as const;

async function compose(cdp: CDPSession) {
  for (const step of STEPS)
    await cdp.send("Input.imeSetComposition", {
      text: step,
      selectionStart: step.length,
      selectionEnd: step.length,
    });
  await cdp.send("Input.insertText", { text: "한글" });
}

const imeCases = [
  { name: "date", text: "x 📅 2026-12-10\n", chip: " 📅 2026-12-10" },
  { name: "resolve stamp", text: "- [x] a ✅ 2026-12-05\n", chip: " ✅ 2026-12-05" },
] as const;

test.describe("IME next to chips", () => {
  test.beforeEach(async ({ page }) => {
    await stampsOff(page);
    await page.addInitScript(() => {
      (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
    });
    await page.goto("/");
    await expect(content(page)).toBeVisible();
    await page.waitForFunction(() => "__postapadEditor" in window);
    await page.getByTestId("new-note").click();
    await expect(content(page)).toHaveAttribute("contenteditable", "true");
  });

  for (const mode of ["formatted", "full"] as const) {
    for (const c of imeCases) {
      const start = c.text.indexOf(c.chip);
      const spots = [
        ["right before", start],
        ["right after", start + c.chip.length],
      ] as const;
      for (const [where, pos] of spots) {
        test(`${mode}: composing ${where} a ${c.name} chip keeps every syllable once`, async ({
          page,
          browserName,
        }) => {
          test.skip(
            browserName !== "chromium",
            "IME events are driven through the Chromium protocol",
          );
          await page.getByTestId(`mode-${mode}`).click();
          await expect(page.getByTestId(`mode-${mode}`)).toHaveAttribute("aria-pressed", "true");
          await ed(page, (h, a) => h.setValue(a as string), c.text);
          await ed(page, (h, a) => h.setSelection(a as number), pos);
          await content(page).focus();
          const cdp = await page.context().newCDPSession(page);
          await compose(cdp);
          await page.waitForTimeout(350);
          expect(await ed(page, (h) => h.getValue())).toBe(
            c.text.slice(0, pos) + "한글" + c.text.slice(pos),
          );
        });
      }
    }
  }
});
