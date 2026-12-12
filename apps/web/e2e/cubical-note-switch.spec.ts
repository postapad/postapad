// Cubical: opening another note eases the editor in from a few px below. That must not flash a scrollbar on the
// stage around the editor. Classic (space-taking) scrollbars are needed to see this, so Chromium only.
import { expect, test } from "./fixtures";
import { openSettingsCategory } from "./support/settings";

type Hook = { createInGroup(group: string, title: string): Promise<string> };

test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

test("opening another note in cubical shows no scrollbar on the editor stage", async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName !== "chromium",
    "classic scrollbars are switched on through a Chromium flag",
  );
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
  await page.evaluate(async () => {
    const hook = (window as unknown as { __postapadTest: Hook }).__postapadTest;
    await hook.createInGroup("", "Alpha");
    await hook.createInGroup("", "Beta");
  });
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  const dialog = page.getByTestId("settings-dialog");
  await openSettingsCategory(page, "appearance");
  await dialog.getByLabel("Style").selectOption("cubical");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.locator("html")).toHaveAttribute("data-style", "cubical");

  const stage = page.locator(".editor-stage");
  for (const title of ["Alpha", "Beta", "Alpha"]) {
    // Start sampling before the click so the first frames of the switch are seen.
    const sampling = stage.evaluate(async (el: HTMLElement) => {
      const seen = new Set<string>();
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => requestAnimationFrame(r));
        seen.add(`${el.offsetWidth - el.clientWidth},${el.offsetHeight - el.clientHeight}`);
      }
      return [...seen];
    });
    await page.getByTestId("note-row").filter({ hasText: title }).click();
    expect(await sampling, `stage scrollbars while opening ${title}`).toEqual(["0,0"]);
  }
});
