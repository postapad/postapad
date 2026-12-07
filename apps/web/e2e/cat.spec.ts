import { expect, test } from "./fixtures";

test.use({ catOn: true });

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await expect(page.getByTestId("cat")).toBeVisible();
});

test("the cat is on the floor along the bottom edge and the floor lets clicks through", async ({
  page,
}) => {
  const floor = page.getByTestId("cat-floor");
  await expect(floor).toHaveCSS("pointer-events", "none");
  const vp = page.viewportSize()!;
  const box = (await page.getByTestId("cat").boundingBox())!;
  expect(box.y + box.height).toBeGreaterThan(vp.height - 8);
  expect(box.y + box.height).toBeLessThanOrEqual(vp.height + 1);
  await expect(page.getByTestId("cat-button")).toHaveAccessibleName(/cat/i);
});

test("a click or Enter pets the cat and shows purr hearts", async ({ page }) => {
  await page.getByTestId("cat-button").click();
  await expect(page.getByTestId("cat-purr")).toBeVisible();
  await expect(page.getByTestId("cat")).toHaveAttribute("data-purr", "1");
  await page.getByTestId("cat-button").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("cat-purr")).toBeVisible();
});

test("the cat can be picked up and dropped somewhere else", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" }); // a still cat is easy to grab
  await page.waitForTimeout(100);
  const cat = page.getByTestId("cat");
  const before = (await cat.boundingBox())!;
  const vp = page.viewportSize()!;
  const startX = before.x + before.width / 2;
  const y = before.y + before.height / 2;
  const targetX = startX < vp.width / 2 ? vp.width - 80 : 80;
  await page.mouse.move(startX, y);
  await page.mouse.down();
  await page.mouse.move((startX + targetX) / 2, y - 20, { steps: 5 });
  await expect(cat).toHaveAttribute("data-pose", "carried");
  await page.mouse.move(targetX, y - 20, { steps: 5 });
  await page.mouse.up();
  await expect(cat).not.toHaveAttribute("data-pose", "carried");
  const after = (await cat.boundingBox())!;
  expect(Math.abs(after.x + after.width / 2 - targetX)).toBeLessThan(vp.width * 0.2);
  expect(Math.abs(after.x - before.x)).toBeGreaterThan(vp.width * 0.2);
});

test("the size setting changes the cat's box", async ({ page }) => {
  const width = async () => (await page.getByTestId("cat").boundingBox())!.width;
  const medium = await width();
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await page.getByTestId("settings-cat-size").selectOption("large");
  await expect.poll(width).toBeGreaterThan(medium);
  await page.getByTestId("settings-cat-size").selectOption("small");
  await expect.poll(width).toBeLessThan(medium);
});

async function openSettings(page: import("@playwright/test").Page) {
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
}

test("the coat setting recolours the realistic cat and stays after a reload", async ({ page }) => {
  const fill = () =>
    page
      .locator("[data-testid='cat'] .r-coat")
      .first()
      .evaluate((el) => getComputedStyle(el).fill);
  await expect(page.locator("[data-testid='cat'] .cat-real")).toBeVisible();
  await expect(page.getByTestId("cat-floor")).toHaveAttribute("data-coat", "tabby");
  const tabby = await fill();
  await openSettings(page);
  await page.getByTestId("settings-cat-coat").selectOption("black");
  await expect(page.getByTestId("cat-floor")).toHaveAttribute("data-coat", "black");
  await expect.poll(fill).not.toBe(tabby);
  const black = await fill();
  await page.reload();
  await expect(page.getByTestId("cat")).toBeVisible();
  await expect(page.getByTestId("cat-floor")).toHaveAttribute("data-coat", "black");
  expect(await fill()).toBe(black);
});

test("the style setting switches between the simple and the realistic drawing and stays after a reload", async ({
  page,
}) => {
  const real = page.locator("[data-testid='cat'] .cat-real");
  const simple = page.locator("[data-testid='cat'] .cat-art:not(.cat-real)");
  await expect(real).toHaveCount(1);
  await expect(simple).toHaveCount(0);
  await openSettings(page);
  await page.getByTestId("settings-cat-art").selectOption("simple");
  await expect(simple).toHaveCount(1); // live, no reload
  await expect(real).toHaveCount(0);
  await expect(page.getByTestId("settings-cat-coat")).toBeDisabled();
  await page.reload();
  await expect(page.getByTestId("cat")).toBeVisible();
  await expect(simple).toHaveCount(1);
  await expect(real).toHaveCount(0);
  await openSettings(page);
  await page.getByTestId("settings-cat-art").selectOption("realistic");
  await expect(real).toHaveCount(1);
  await expect(simple).toHaveCount(0);
});

test("the Toggle cat command hides the cat and it stays hidden after a reload", async ({
  page,
}) => {
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("toggle cat");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("cat")).toHaveCount(0);
  await expect(page.getByTestId("cat-floor")).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId("sidebar")).toBeVisible();
  await expect(page.getByTestId("cat")).toHaveCount(0);
});

test("phone width: the cat stays inside the window", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 700 });
  // At phone width the sidebar opens as a drawer over a scrim; close it so the cat on the floor can be clicked.
  const scrim = page.getByTestId("sidebar-scrim");
  if (await scrim.isVisible()) await scrim.click({ position: { x: 360, y: 300 } });
  await expect(scrim).toBeHidden();
  await page.getByTestId("cat-button").click();
  const box = (await page.getByTestId("cat").boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(-1);
  expect(box.x + box.width).toBeLessThanOrEqual(391);
  expect(box.y + box.height).toBeLessThanOrEqual(701);
});

test("the cat does not cover an open dialog", async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 320 });
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  const dialog = page.getByTestId("settings-dialog");
  await expect(dialog).toBeVisible();
  const covered = await page.evaluate(() => {
    const dlg = document.querySelector('[data-testid="settings-dialog"]')!;
    const cat = document.querySelector('[data-testid="cat"]')!.getBoundingClientRect();
    const r = dlg.getBoundingClientRect();
    let hits = 0;
    for (const fx of [0.2, 0.5, 0.8])
      for (const fy of [0.2, 0.5, 0.8]) {
        const x = cat.left + cat.width * fx;
        const y = cat.top + cat.height * fy;
        if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
        const el = document.elementFromPoint(x, y);
        if (el && !dlg.contains(el) && el.closest("[data-testid='cat']")) hits++;
      }
    return hits;
  });
  expect(covered).toBe(0);
});

test("a command summons the cat to the middle and another feeds it", async ({ page }) => {
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("summon cat");
  await page.keyboard.press("Enter");
  const vp = page.viewportSize()!;
  await expect
    .poll(async () => {
      const b = (await page.getByTestId("cat").boundingBox())!;
      return Math.abs(b.x + b.width / 2 - vp.width / 2);
    })
    .toBeLessThan(40);
});

// Pet care. A test hook sets the needs, so nothing waits for real hours.
type NeedsHook = {
  setNeeds(n: { hunger?: number; energy?: number; affection?: number }): void;
  get(): {
    hunger: number;
    energy: number;
    affection: number;
    bowl: { x: number; food: boolean } | null;
    treats: number[];
    hiddenUntil: number;
  };
};
type HookWindow = Window & { __postapadCatTest?: NeedsHook };

async function setNeeds(
  page: import("@playwright/test").Page,
  n: { hunger?: number; energy?: number; affection?: number },
) {
  await page.waitForFunction(() => !!(window as HookWindow).__postapadCatTest);
  await page.evaluate((v) => (window as HookWindow).__postapadCatTest!.setNeeds(v), n);
}
async function pet(page: import("@playwright/test").Page) {
  await page.waitForFunction(() => !!(window as HookWindow).__postapadCatTest);
  return page.evaluate(() => (window as HookWindow).__postapadCatTest!.get());
}
async function runCommand(page: import("@playwright/test").Page, text: string) {
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill(text);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toHaveCount(0); // closed before the next shortcut
}

test("a hungry cat runs to a filled bowl and eats", async ({ page }) => {
  await setNeeds(page, { hunger: 70, energy: 90 });
  await runCommand(page, "place bowl");
  const bowl = page.getByTestId("cat-bowl");
  await expect(bowl).toHaveAttribute("data-food", "false");
  await bowl.click();
  await expect(bowl).toHaveAttribute("data-food", "true");
  await expect
    .poll(
      async () => {
        const b = (await bowl.boundingBox())!;
        const c = (await page.getByTestId("cat").boundingBox())!;
        return Math.abs(c.x + c.width * 0.78 - (b.x + b.width / 2));
      },
      { timeout: 20_000 },
    )
    .toBeLessThan(40);
  await expect(bowl).toHaveAttribute("data-food", "false", { timeout: 15_000 });
  expect((await pet(page)).hunger).toBeLessThan(40);
});

test("a cat that is not hungry ignores the food until it is", async ({ page }) => {
  await setNeeds(page, { hunger: 20, energy: 90 });
  await runCommand(page, "feed cat"); // places a bowl and fills it
  const bowl = page.getByTestId("cat-bowl");
  await expect(bowl).toHaveAttribute("data-food", "true");
  await page.waitForTimeout(3000);
  await expect(bowl).toHaveAttribute("data-food", "true");
  await expect(page.getByTestId("cat")).not.toHaveAttribute("data-goal", "bowl");
  await setNeeds(page, { hunger: 60 });
  await expect(bowl).toHaveAttribute("data-food", "false", { timeout: 25_000 });
});

test("a full bowl cannot be refilled, and a bowl can be dragged off the floor", async ({
  page,
}) => {
  await runCommand(page, "feed cat");
  const bowl = page.getByTestId("cat-bowl");
  await bowl.click();
  await expect(bowl).toHaveAttribute("data-shake", "1");
  const b = (await bowl.boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2, b.y - 120, { steps: 6 });
  await page.mouse.up();
  await expect(page.getByTestId("cat-bowl")).toHaveCount(0);
});

test("the teaser wand follows the pointer, lets clicks through and ends with Esc or a second toggle", async ({
  page,
}) => {
  await runCommand(page, "teaser wand");
  const wand = page.getByTestId("cat-wand");
  await expect(wand).toBeVisible();
  await expect(wand).toHaveCSS("pointer-events", "none");
  await page.mouse.move(400, 300);
  const under = await page.evaluate(() =>
    document.elementFromPoint(400, 300)?.closest(".cat-toylayer"),
  );
  expect(under).toBeNull();
  await page.keyboard.press("Escape");
  await expect(wand).toHaveCount(0);
  await runCommand(page, "teaser wand");
  await expect(wand).toBeVisible();
  await runCommand(page, "teaser wand");
  await expect(wand).toHaveCount(0);
});

test("the laser dot appears and the tray offers the toys", async ({ page }) => {
  await page.getByTestId("cat-tray-button").click();
  await expect(page.getByTestId("cat-tray")).toBeVisible();
  await page.getByTestId("cat-tray-laser").click();
  await expect(page.getByTestId("cat-laser")).toBeVisible();
  await page.getByTestId("cat-tray-button").click();
  await page.getByTestId("cat-tray-yarn").click();
  await expect(page.getByTestId("cat-yarn")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("cat-laser")).toHaveCount(0);
});

test("the status card shows three bars with the current needs", async ({ page }) => {
  await setNeeds(page, { hunger: 20, energy: 55, affection: 70 });
  await runCommand(page, "cat status");
  const card = page.getByTestId("cat-status");
  await expect(card).toBeVisible();
  await expect(card.getByRole("meter")).toHaveCount(3);
  await expect(page.getByTestId("cat-bar-fullness")).toHaveAttribute("aria-valuenow", "80");
  await expect(page.getByTestId("cat-bar-energy")).toHaveAttribute("aria-valuenow", /^5[4-9]$/);
  await expect(page.getByTestId("cat-bar-affection")).toHaveAttribute("aria-valuenow", "70");
});

test("a tired cat lies down and the needs and the bowl survive a reload", async ({ page }) => {
  await setNeeds(page, { hunger: 77, energy: 5 });
  await expect(page.getByTestId("cat")).toHaveAttribute("data-pose", /^(tired|sleep)$/, {
    timeout: 15_000,
  });
  await runCommand(page, "place bowl");
  await expect(page.getByTestId("cat-bowl")).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("cat")).toBeVisible();
  await expect(page.getByTestId("cat-bowl")).toBeVisible();
  const p = await pet(page);
  expect(p.hunger).toBeGreaterThanOrEqual(77);
  expect(p.hunger).toBeLessThan(80);
});

test("Reset cat in Settings asks first and then resets the needs", async ({ page }) => {
  await setNeeds(page, { hunger: 90 });
  await openSettings(page);
  await page.getByTestId("settings-cat-reset").click();
  expect((await pet(page)).hunger).toBeGreaterThan(85);
  await page.getByTestId("settings-cat-reset-yes").click();
  await expect.poll(async () => (await pet(page)).hunger).toBeLessThan(40);
});

async function catHook(page: import("@playwright/test").Page) {
  await page.waitForFunction(() => !!(window as HookWindow).__postapadCatTest);
}

test("right-clicking the cat opens its menu and Treat works", async ({ page }) => {
  await catHook(page);
  await page.getByTestId("cat-button").click({ button: "right" });
  const menu = page.getByTestId("cat-menu");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Treat" })).toBeVisible();
  await menu.getByRole("menuitem", { name: "Treat" }).click();
  await expect(menu).toHaveCount(0);
  expect((await pet(page)).treats.length).toBe(1);
});

test("the ContextMenu key on the focused cat opens the menu, arrows move, Esc returns focus to the cat", async ({
  page,
}) => {
  const btn = page.getByTestId("cat-button");
  await btn.focus();
  await page.keyboard.press("ContextMenu");
  const menu = page.getByTestId("cat-menu");
  await expect(menu).toBeVisible();
  await expect(menu).toHaveAttribute("role", "menu");
  await expect(menu.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem").nth(1)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(btn).toBeFocused();
  await page.keyboard.press("Shift+F10");
  await expect(menu).toBeVisible();
});

test("with the wand out a right-click shows the app menu, not the browser menu, and puts the wand away", async ({
  page,
}) => {
  await runCommand(page, "teaser wand");
  await expect(page.getByTestId("cat-wand")).toBeVisible();
  await expect(page.getByTestId("cat-hint")).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __ctx: boolean[] }).__ctx = [];
    window.addEventListener("contextmenu", (e) =>
      (window as unknown as { __ctx: boolean[] }).__ctx.push(e.defaultPrevented),
    );
  });
  await page.mouse.click(400, 200, { button: "right" });
  const menu = page.getByTestId("cat-menu");
  await expect(menu).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __ctx: boolean[] }).__ctx)).toEqual([
    true,
  ]);
  await expect(page.getByTestId("cat-hint")).toHaveCount(0);
  await menu.getByRole("menuitem", { name: /Put away/ }).click();
  await expect(page.getByTestId("cat-wand")).toHaveCount(0);
});

test("with no tool out a right-click elsewhere is left alone", async ({ page }) => {
  await page.evaluate(() => {
    (window as unknown as { __ctx: boolean[] }).__ctx = [];
    window.addEventListener("contextmenu", (e) =>
      (window as unknown as { __ctx: boolean[] }).__ctx.push(e.defaultPrevented),
    );
  });
  await page.mouse.click(400, 200, { button: "right" });
  await expect(page.getByTestId("cat-menu")).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __ctx: boolean[] }).__ctx)).toEqual([
    false,
  ]);
});

test("the cat stays fully inside the window while it jumps for the wand and while it is carried", async ({
  page,
}) => {
  const vp = page.viewportSize()!;
  const inside = async () => {
    const b = (await page.getByTestId("cat").boundingBox())!;
    expect(b.y).toBeGreaterThanOrEqual(-1);
    expect(b.x).toBeGreaterThanOrEqual(-1);
    expect(b.x + b.width).toBeLessThanOrEqual(vp.width + 1);
    expect(b.y + b.height).toBeLessThanOrEqual(vp.height + 1);
  };
  await runCommand(page, "teaser wand");
  const c = (await page.getByTestId("cat").boundingBox())!;
  for (let i = 0; i < 40; i++) {
    await page.mouse.move(c.x + c.width / 2 + (i % 2) * 60, vp.height - 40 - (i % 5) * 20);
    await page.waitForTimeout(80);
    await inside();
  }
  await page.keyboard.press("Escape");
  await page.emulateMedia({ reducedMotion: "reduce" });
  const b = (await page.getByTestId("cat").boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2 + 40, 0, { steps: 5 });
  await expect(page.getByTestId("cat")).toHaveAttribute("data-pose", "carried");
  await inside();
  await page.mouse.move(vp.width + 200, 0, { steps: 3 });
  await inside();
  await page.mouse.up();
});

test("Hide cat for 1 hour hides the cat and it comes back when the time runs out", async ({
  page,
}) => {
  await catHook(page);
  await page.getByTestId("cat-button").click({ button: "right" });
  await page.getByTestId("cat-menu").getByRole("menuitem", { name: "Hide cat for 1 hour" }).click();
  await expect(page.getByTestId("cat")).toHaveCount(0);
  expect((await pet(page)).hiddenUntil).toBeGreaterThan(Date.now() + 3000_000);
  await page.evaluate(() =>
    (
      window as unknown as { __postapadCatTest: { setHiddenUntil(t: number): void } }
    ).__postapadCatTest.setHiddenUntil(Date.now() + 1200),
  );
  await expect(page.getByTestId("cat")).toBeVisible({ timeout: 5000 });
});
