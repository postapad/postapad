// Link previews and video embeds are opt-in. Defaults: nothing leaves the app origin and no frame can load
// (a startup CSP blocks every frame). Previews never fetch. Embeds load a sandboxed player only after a click.
// Third-party players are stubbed so the tests stay offline.
import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { openSettingsCategory } from "./support/settings";

const KEY = "postapad:settings";
const VIDEO_ID = "dQw4w9WgXcQ";
const PLAYER = `https://www.youtube-nocookie.com/embed/${VIDEO_ID}`;
const BODY = [
  "# Links",
  "Read [the spec](https://example.com/spec) and https://docs.example.org/x today.",
  "",
  `[Conference talk](https://youtu.be/${VIDEO_ID})`,
  "",
].join("\n");

type Hook = { setBody(id: string, body: string): Promise<void>; ids(): string[] };
const hook = <T>(page: Page, fn: (h: Hook, a: string[]) => Promise<T> | T, args: string[] = []) =>
  page.evaluate(
    ([src, a]) =>
      new Function("h", "a", `return (${src})(h, a)`)(
        (globalThis as unknown as { __postapadTest: Hook }).__postapadTest,
        a,
      ) as Promise<T>,
    [fn.toString(), args] as [string, string[]],
  );

/** Off-origin requests of the app page (all its frames). The context stubs them: nothing reaches the network. */
async function guardNetwork(page: Page, context: BrowserContext): Promise<string[]> {
  const external: string[] = [];
  page.on("request", (r) => {
    if (new URL(r.url()).hostname !== "localhost") external.push(r.url());
  });
  await context.route(
    (url) => url.hostname !== "localhost",
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "text/html",
        body: "<!doctype html><title>stub</title><p>stub player</p>",
      }),
  );
  return external;
}

async function withSettings(page: Page, settings: Record<string, unknown>): Promise<void> {
  await page.addInitScript(
    ({ k, v }: { k: string; v: string }) => {
      if (!sessionStorage.getItem("seeded")) {
        localStorage.setItem(k, v);
        sessionStorage.setItem("seeded", "1");
      }
    },
    { k: KEY, v: JSON.stringify(settings) },
  );
}

async function openNoteWithLinks(page: Page): Promise<void> {
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  const before = await page.getByTestId("note-row").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  const ids = await hook(page, (h) => h.ids());
  await hook(page, (h, a) => h.setBody(a[0]!, a[1]!), [ids[ids.length - 1]!, BODY]);
  await expect(page.getByTestId("note-row").filter({ hasText: "Links" })).toHaveCount(1);
}

const framesOffMeta = (page: Page) => page.locator('meta[data-postapad="frames-off"]');

test("defaults: no cards, no frames, frames blocked by CSP, no external request", async ({
  page,
  context,
}) => {
  const external = await guardNetwork(page, context);
  // Every request of the whole context (pages, popups, workers), not only the app page.
  const all: string[] = [];
  context.on("request", (r) => all.push(r.url()));
  await openNoteWithLinks(page);
  // With embeds off the only frame the page may open is the app's own locked plugin network frame.
  await expect(framesOffMeta(page)).toHaveAttribute(
    "content",
    `frame-src ${new URL(page.url()).origin}/plugin-net.html`,
  );
  // Give the strip time to appear if it wrongly would (it reads the saved note).
  await page.waitForTimeout(500);
  await expect(page.getByTestId("link-strip")).toHaveCount(0);
  await expect(page.locator("iframe")).toHaveCount(0);
  // The settings dialog with both switches off adds nothing either.
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await openSettingsCategory(page, "links");
  await expect(page.getByTestId("settings-embeds")).not.toBeChecked();
  await expect(page.getByTestId("settings-link-preview")).not.toBeChecked();
  await page.keyboard.press("Escape");
  await expect(page.locator("iframe")).toHaveCount(0);
  expect(external).toEqual([]);
  expect(all.length).toBeGreaterThan(0);
  const origin = new URL(page.url()).origin;
  expect(all.filter((u) => !u.startsWith(`${origin}/`))).toEqual([]);
});

test("defaults: a frame to an allowlisted player is still blocked by the browser", async ({
  page,
  context,
  allowProblems,
}) => {
  const problems = allowProblems();
  const external = await guardNetwork(page, context);
  await page.goto("/");
  await expect(framesOffMeta(page)).toHaveCount(1);
  await page.evaluate((src) => {
    const f = document.createElement("iframe");
    f.src = src;
    document.body.append(f);
  }, PLAYER);
  await expect.poll(() => problems.csp.length).toBeGreaterThan(0);
  expect(problems.csp[0]).toContain("frame-src");
  expect(external).toEqual([]);
  expect(problems.pageErrors).toEqual([]);
  for (const m of problems.console) expect(m).toMatch(/Content Security Policy/i);
});

test("link preview shows the written title and host, fetches nothing, opens outside", async ({
  page,
  context,
}) => {
  const external = await guardNetwork(page, context);
  await withSettings(page, { linkPreview: true });
  await openNoteWithLinks(page);
  const cards = page.getByTestId("link-card");
  await expect(cards).toHaveCount(3);
  await expect(page.getByTestId("link-card-title")).toHaveText([
    "the spec",
    "docs.example.org",
    "Conference talk",
  ]);
  await expect(page.getByTestId("link-card-host")).toHaveText([
    "example.com",
    "docs.example.org",
    "youtu.be",
  ]);
  // Embeds are off: no player button, no frame.
  await expect(page.getByTestId("embed-load")).toHaveCount(0);
  await expect(page.locator("iframe")).toHaveCount(0);

  const open = page.getByTestId("link-card-open").first();
  await expect(open).toHaveAttribute("target", "_blank");
  await expect(open).toHaveAttribute("rel", "noopener noreferrer");
  const before = page.url();
  const [popup] = await Promise.all([context.waitForEvent("page"), open.click()]);
  await popup.close();
  expect(page.url()).toBe(before);
  expect(external).toEqual([]);
});

test("embeds: the sandboxed player loads only after a click", async ({ page, context }) => {
  const external = await guardNetwork(page, context);
  await withSettings(page, { embeds: true });
  await openNoteWithLinks(page);
  await expect(framesOffMeta(page)).toHaveCount(0);
  // Previews are off: only the video link is listed.
  await expect(page.getByTestId("link-card")).toHaveCount(1);
  const load = page.getByTestId("embed-load");
  await expect(load).toHaveText("Load YouTube video");
  await page.waitForTimeout(300);
  await expect(page.locator("iframe")).toHaveCount(0);
  expect(external).toEqual([]);

  await load.click();
  const frame = page.getByTestId("embed-frame");
  await expect(frame).toHaveAttribute("src", PLAYER);
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts allow-same-origin");
  await expect(frame).toHaveAttribute("referrerpolicy", "strict-origin");
  await expect(
    page.frameLocator('[data-testid="embed-frame"]').getByText("stub player"),
  ).toBeVisible();
  expect(external).toEqual([PLAYER]);
});

test("turning embeds on needs a reload; turning them off removes players at once", async ({
  page,
  context,
}) => {
  const external = await guardNetwork(page, context);
  await openNoteWithLinks(page);
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  const dialog = page.getByTestId("settings-dialog");
  await openSettingsCategory(page, "links");
  await dialog.getByLabel("Allow video embeds").check();
  await expect(dialog.getByTestId("settings-embeds-reload")).toBeVisible();
  await page.keyboard.press("Escape");
  // The startup lock is still in place: the strip asks for a reload instead of offering the player.
  await expect(page.getByTestId("embed-locked")).toBeVisible();
  await expect(page.getByTestId("embed-load")).toHaveCount(0);

  await page.getByTestId("embed-reload").click();
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await expect(framesOffMeta(page)).toHaveCount(0);
  await page.getByTestId("note-row").filter({ hasText: "Links" }).click();
  await page.getByTestId("embed-load").click();
  await expect(page.getByTestId("embed-frame")).toHaveCount(1);

  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await openSettingsCategory(page, "links");
  await page.getByTestId("settings-dialog").getByLabel("Allow video embeds").uncheck();
  await expect(page.locator("iframe")).toHaveCount(0);
  await expect(framesOffMeta(page)).toHaveCount(1);
  expect(external).toEqual([PLAYER]);
});
