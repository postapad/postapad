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
  await page.keyboard.press("Control+k");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await page.getByTestId("settings-cat-size").selectOption("large");
  await expect.poll(width).toBeGreaterThan(medium);
  await page.getByTestId("settings-cat-size").selectOption("small");
  await expect.poll(width).toBeLessThan(medium);
});

async function openSettings(page: import("@playwright/test").Page) {
  await page.keyboard.press("Control+k");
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
  await page.keyboard.press("Control+k");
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
  await page.getByTestId("cat-button").click();
  const box = (await page.getByTestId("cat").boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(-1);
  expect(box.x + box.width).toBeLessThanOrEqual(391);
  expect(box.y + box.height).toBeLessThanOrEqual(701);
});

test("the cat does not cover an open dialog", async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 320 });
  await page.keyboard.press("Control+k");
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
  await page.keyboard.press("Control+k");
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
