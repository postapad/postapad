import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { openSettingsCategory } from "./support/settings";

const SHOTS = process.env.SHOTS ?? "";

// Each scenario hovers every menu title several times; on a shared CI machine WebKit needs about a minute for that.
test.describe.configure({ timeout: 120_000 });

type Box = { x: number; y: number; w: number; h: number };

/** Rect of the visible highlight for a menu title: the glide pill in Cubical, the title's own box in Classic. */
async function rects(page: Page, index: number): Promise<{ item: Box; mark: Box | null }> {
  return page.evaluate((i) => {
    // -1: whichever title the pill should be on (hovered, open or keyboard-focused), as the DOM says.
    const t =
      i >= 0
        ? document.querySelectorAll<HTMLElement>(".menubar .menu-top")[i]!
        : document.querySelector<HTMLElement>(
            '.menubar .menu-top:hover, .menubar .menu-top[aria-expanded="true"], .menubar .menu-top:focus-visible',
          )!;
    const r = t.getBoundingClientRect();
    const pill = document.querySelector<HTMLElement>(".menubar > .glide-pill");
    // The glide is a CSS transition. On a busy CI machine headless WebKit can leave it pending (never started)
    // until some other frame is produced, so the pill sits at its previous place although its target is right.
    // The test checks where the pill is placed, not how it gets there: jump every transition to its end.
    pill?.getAnimations().forEach((a) => a.finish());
    const p = pill && pill.dataset.on === "true" ? pill.getBoundingClientRect() : null;
    const b = (q: DOMRect): { x: number; y: number; w: number; h: number } => ({
      x: q.left,
      y: q.top,
      w: q.width,
      h: q.height,
    });
    return { item: b(r), mark: p ? b(p) : null };
  }, index);
}

async function expectAligned(page: Page, style: string, label: string): Promise<void> {
  const count = await page.locator(".menubar .menu-top").count();
  expect(count).toBeGreaterThan(3);
  for (let i = 0; i < count; i++) {
    const top = page.locator(".menubar .menu-top").nth(i);
    await top.hover();
    if (style === "cubical") {
      await expect
        .poll(
          async () => {
            const { item, mark } = await rects(page, i);
            if (!mark) return "no pill";
            const d = Math.max(
              Math.abs(item.x - mark.x),
              Math.abs(item.y - mark.y),
              Math.abs(item.w - mark.w),
              Math.abs(item.h - mark.h),
            );
            return d <= 1 ? "ok" : `off by ${d.toFixed(1)}px`;
          },
          { message: `${label}: menu ${i}` },
        )
        .toBe("ok");
    }
    if (SHOTS)
      await page.screenshot({
        path: `${SHOTS}/${label}-${i}.png`,
        clip: { x: 0, y: 0, width: 900, height: 60 },
      });
  }
  // Open state: the pill follows the open title too.
  await page.locator(".menubar .menu-top").nth(2).click();
  await page.mouse.move(600, 400);
  if (style === "cubical") {
    await expect
      .poll(
        async () => {
          const { item, mark } = await rects(page, 2);
          return mark ? Math.max(Math.abs(item.x - mark.x), Math.abs(item.w - mark.w)) <= 1 : false;
        },
        { message: `${label}: open menu` },
      )
      .toBe(true);
  }
  await page.keyboard.press("Escape");
}

for (const style of ["cubical", "classic"]) {
  test(`menubar highlight matches its title: ${style}, Korean from load, back to English, hover across an open menu`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.addInitScript((s) => {
      if (!sessionStorage.getItem("seeded")) {
        localStorage.setItem("postapad:settings", JSON.stringify({ uiStyle: s, lang: "ko" }));
        sessionStorage.setItem("seeded", "1");
      }
    }, style);
    await page.goto("/");
    await expect(page.locator(".menubar .menu-top").first()).not.toHaveText("File");
    await page.evaluate(() => document.fonts.ready);
    await expectAligned(page, style, `${style}-ko-load`);

    // Open one menu, then hover across the other titles while it stays open.
    await page.locator(".menubar .menu-top").first().click();
    for (const i of [1, 2, 4]) {
      await page.locator(".menubar .menu-top").nth(i).hover();
      await expectStillAligned(page, style, -1, `${style}-ko-across-${i}`);
    }
    await page.keyboard.press("Escape");

    await page.locator(".menubar .menu-top").first().hover();
    await page.keyboard.press("Control+Shift+P");
    await page.getByRole("dialog").getByRole("combobox").fill("설정");
    await page.keyboard.press("Enter");
    const dialog = page.getByTestId("settings-dialog");
    await openSettingsCategory(page, "general");
    await dialog.getByTestId("settings-lang").selectOption("en");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.locator(".menubar .menu-top").first()).toHaveText("File");
    await expectStillAligned(page, style, -1, `${style}-en-rest`);
    await expectAligned(page, style, `${style}-en-again`);
  });

  for (const width of [1280, 900]) {
    test(`menubar highlight matches its title: ${style} at ${width}px, after a language switch`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.addInitScript((s) => {
        if (!sessionStorage.getItem("seeded")) {
          localStorage.setItem("postapad:settings", JSON.stringify({ uiStyle: s, lang: "en" }));
          sessionStorage.setItem("seeded", "1");
        }
      }, style);
      await page.goto("/");
      await expect(page.locator("html")).toHaveAttribute("data-style", style);
      await page.evaluate(() => document.fonts.ready);
      await expectAligned(page, style, `${style}-${width}-en`);

      // Language switch changes every title's width while the pointer rests on the first title.
      await page.locator(".menubar .menu-top").first().hover();
      await page.keyboard.press("Control+Shift+P");
      await page.getByRole("dialog").getByRole("combobox").fill("settings");
      await page.keyboard.press("Enter");
      const dialog = page.getByTestId("settings-dialog");
      await openSettingsCategory(page, "general");
      await dialog.getByTestId("settings-lang").selectOption("ko");
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(page.locator(".menubar .menu-top").first()).not.toHaveText("File");
      await expectStillAligned(page, style, -1, `${style}-${width}-ko-rest`);
      await expectAligned(page, style, `${style}-${width}-ko`);

      // A larger UI font widens every title without any pointer or key event.
      await page.locator(".menubar .menu-top").nth(1).hover();
      await page.evaluate(() => document.documentElement.style.setProperty("--fs-md", "22px"));
      await expectStillAligned(page, style, -1, `${style}-${width}-big`);
    });
  }
}

/** The pointer has not moved: the pill must still match the title it rests on after a layout change. */
async function expectStillAligned(
  page: Page,
  style: string,
  i: number,
  label: string,
): Promise<void> {
  if (style !== "cubical") return;
  await expect
    .poll(
      async () => {
        const { item, mark } = await rects(page, i);
        if (!mark) return "no pill";
        const d = Math.max(
          Math.abs(item.x - mark.x),
          Math.abs(item.w - mark.w),
          Math.abs(item.h - mark.h),
        );
        return d <= 1 ? "ok" : `off by ${d.toFixed(1)}px`;
      },
      { message: label },
    )
    .toBe("ok");
  if (SHOTS)
    await page.screenshot({
      path: `${SHOTS}/${label}.png`,
      clip: { x: 0, y: 0, width: 900, height: 60 },
    });
}

test("menubar highlight matches its title when the interface size is above 100%", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(() => {
    localStorage.setItem(
      "postapad:settings",
      JSON.stringify({ uiStyle: "cubical", lang: "ko", uiScale: 1.1 }),
    );
  });
  await page.goto("/");
  await expect(page.locator("html")).toHaveCSS("zoom", "1.1");
  await page.evaluate(() => document.fonts.ready);
  await expectAligned(page, "cubical", "cubical-zoom-1.1");
});
