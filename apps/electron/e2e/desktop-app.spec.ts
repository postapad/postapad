import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

// The web app running as the desktop app: notes are files in the vault folder. Needs `npm run build` and
// `npm run build:web` first (the test:e2e:electron script does both).
const appDir = resolve(__dirname, "..");

const mdFiles = (dir: string): string[] => readdirSync(dir).filter((f) => f.endsWith(".md"));
const editor = (page: Page) => page.locator(".editor-host .cm-content");

async function launch(
  userData: string,
  vault: string | null,
  extraArgs: string[] = [],
): Promise<{ app: ElectronApplication; page: Page; errors: string[] }> {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    POSTAPAD_USER_DATA: userData,
  };
  if (vault) env.POSTAPAD_VAULT = vault;
  else delete env.POSTAPAD_VAULT;
  const app = await electron.launch({ args: [appDir, ...extraArgs], env });
  const page = await app.firstWindow();
  const errors: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(String(e)));
  return { app, page, errors };
}

test.describe("with a vault folder", () => {
  let userData = "";
  let vault = "";
  let app: ElectronApplication;
  let page: Page;
  let errors: string[] = [];

  test.beforeAll(async () => {
    userData = mkdtempSync(join(tmpdir(), "postapad-e2e-ud-"));
    vault = mkdtempSync(join(tmpdir(), "postapad-e2e-notes-"));
    ({ app, page, errors } = await launch(userData, vault));
    await expect(page.getByTestId("new-note")).toBeVisible({ timeout: 30_000 });
  });

  test.afterAll(async () => {
    await app.close();
    rmSync(userData, { recursive: true, force: true });
    rmSync(vault, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  test("a note made in the UI is a .md file in the vault folder (Korean title included)", async () => {
    await page.getByTestId("new-note").click();
    await expect(editor(page)).toBeVisible();
    await editor(page).click();
    await page.keyboard.type("# 한글 제목 Hello", { delay: 30 });
    await expect
      .poll(() => mdFiles(vault).map((f) => readFileSync(join(vault, f), "utf8")), {
        timeout: 15_000,
      })
      .toEqual([expect.stringContaining("한글 제목 Hello")]);
    const [name] = mdFiles(vault);
    expect(name).toMatch(/한글/);
    // The browser-only parts are not there.
    await expect(page.locator("#pwa-status .offline-badge")).toHaveCount(0);
    await expect(page.getByTestId("update-badge")).toHaveCount(0);
  });

  test("an edit made to the file by another program shows up and is not overwritten", async () => {
    const [name] = mdFiles(vault);
    const file = join(vault, name!);
    const before = readFileSync(file, "utf8");
    writeFileSync(file, before.replace("한글 제목 Hello", "한글 제목 Hello from outside"));
    await expect(editor(page)).toContainText("from outside", { timeout: 15_000 });
    // Typing on top of the outside change keeps both.
    await editor(page).click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(" and more", { delay: 20 });
    // The file is renamed with its title, so it is found again by listing the folder.
    await expect
      .poll(() => mdFiles(vault).map((f) => readFileSync(join(vault, f), "utf8")), {
        timeout: 15_000,
      })
      .toEqual([expect.stringMatching(/from outside and more/)]);
  });

  test("a file deleted by another program stays deleted and the typed text is kept", async () => {
    const [name] = mdFiles(vault);
    const file = join(vault, name!);
    // Wait until everything typed so far is stored, so the delete cannot land in the middle of a save.
    await expect
      .poll(() => readFileSync(file, "utf8"), { timeout: 15_000 })
      .toContain("from outside and more");
    await page.waitForTimeout(1500);
    await editor(page).click();
    await page.keyboard.press("Control+End");
    // Another program deletes the file, and the user keeps typing: the next save must not bring it back.
    unlinkSync(file);
    await page.keyboard.type(" unsaved tail", { delay: 20 });
    await expect(page.getByTestId("banner-missing")).toBeVisible({ timeout: 15_000 });
    await expect(editor(page)).toContainText("from outside and more");
    // Give any wrongly retried save time to land: the file must not come back.
    await page.waitForTimeout(3000);
    expect(mdFiles(vault)).toEqual([]);
    await page.getByTestId("missing-save-as-note").click();
    await expect
      .poll(() => mdFiles(vault).map((f) => readFileSync(join(vault, f), "utf8")), {
        timeout: 15_000,
      })
      .toEqual([expect.stringContaining("from outside and more")]);
  });

  test("File menu offers the vault entries and Help checks the installer (off in a dev build)", async () => {
    await page.getByRole("menuitem", { name: "File", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: "Open vault folder…" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Switch vault" })).toBeVisible();
    const reveal = process.platform === "win32" ? "Reveal in Explorer" : "Reveal in file manager";
    await expect(page.getByRole("menuitem", { name: reveal })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByRole("menuitem", { name: "Help", exact: true }).click();
    await page.getByRole("menuitem", { name: "Check for updates" }).click();
    // No test feed is set, so this unpacked app makes no update request at all.
    await expect(page.getByTestId("update-shell-action")).toContainText(
      "Update checks are off in this development build.",
    );
    await expect(page.getByTestId("update-shell-status")).toContainText("Not available");
    await expect(page.getByTestId("update-row-status")).toContainText("Not available");
    await expect(page.getByTestId("update-last-checked")).toContainText("not yet");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("update-dialog")).toBeHidden();
  });

  test("Switch vault opens the picker with the folder choices", async () => {
    await page.getByRole("menuitem", { name: "File", exact: true }).click();
    await page.getByRole("menuitem", { name: "Switch vault" }).click();
    await expect(page.getByTestId("vault-dialog")).toBeVisible();
    await expect(page.getByTestId("vault-open-folder")).toBeVisible();
    await expect(page.getByTestId("vault-use-default")).toContainText("Documents");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("vault-dialog")).toBeHidden();
  });

  test("an error from the shell is an in-app modal, not an OS dialog", async () => {
    // The folder picker is native: stub it, and put it back afterwards (the app is shared by this describe).
    await app.evaluate(({ dialog }, home) => {
      const g = globalThis as { realOpenDialog?: unknown };
      g.realOpenDialog = dialog.showOpenDialog;
      dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [home] });
    }, homedir());
    try {
      // The home folder itself cannot be a vault: main reports it, as an in-app modal with one button.
      await page.getByRole("menuitem", { name: "File", exact: true }).click();
      await page.getByRole("menuitem", { name: "Switch vault" }).click();
      await page.getByTestId("vault-open-folder").click();
      const box = page.getByTestId("shell-dialog");
      await expect(box).toBeVisible();
      await expect(box).toHaveAttribute("data-type", "error");
      await expect(box.getByTestId("shell-dialog-message")).toContainText("home folder");
      await expect(box.getByRole("button")).toHaveCount(1);
      await expect(box.getByTestId("shell-dialog-button-0")).toBeFocused();
      // Escape gives the safe answer and closes it.
      await page.keyboard.press("Escape");
      await expect(box).toBeHidden();
      if (await page.getByTestId("vault-dialog").isVisible()) await page.keyboard.press("Escape");
      await expect(page.getByTestId("new-note")).toBeVisible();
    } finally {
      await app.evaluate(({ dialog }) => {
        const g = globalThis as { realOpenDialog?: typeof dialog.showOpenDialog };
        if (g.realOpenDialog) dialog.showOpenDialog = g.realOpenDialog;
      });
    }
  });

  test("there are no profiles in the desktop app, and ?profile= does not open one", async () => {
    await expect(page.locator(".profile-chip-wrap")).toHaveCount(0);
    await page.getByRole("menuitem", { name: "File", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: "Open vault folder…" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: /profile/i })).toHaveCount(0);
    await page.keyboard.press("Escape");
    // Mod+Alt+P (matched by key position) lists the windows; it never opens a profile menu.
    await page.keyboard.press("Control+Alt+KeyP");
    await expect(page.getByTestId("profile-menu")).toHaveCount(0);
    await page.keyboard.press("Escape");
    // The page resolves to the default profile whatever the address asks for.
    const profile = await page.evaluate(() => sessionStorage.getItem("postapad:profile"));
    expect(profile).toBe("default");
  });

  test("every app-bar control opts out of the title-bar drag area", async () => {
    // The overlay (and so the drag area) exists on Windows only.
    test.skip(process.platform !== "win32", "title-bar overlay is Windows only");
    await expect(page.locator("html[data-overlay]")).toHaveCount(1);
    const regions = await page.evaluate(() => {
      const region = (el: Element): string => {
        const cs = getComputedStyle(el);
        return cs.getPropertyValue("app-region") || cs.getPropertyValue("-webkit-app-region");
      };
      return {
        bar: region(document.querySelector(".menubar-wrap")!),
        controls: Array.from(document.querySelectorAll(".menubar-wrap button")).map((b) => ({
          name: b.getAttribute("class") ?? b.textContent ?? "",
          region: region(b),
        })),
      };
    });
    expect(regions.bar).toBe("drag");
    expect(regions.controls.length).toBeGreaterThan(3);
    expect(regions.controls.filter((c) => c.region !== "no-drag")).toEqual([]);
    expect(regions.controls.some((c) => c.name.includes("calendar-toggle"))).toBe(true);
  });

  test("boot and use logged no console errors", () => {
    expect(errors).toEqual([]);
  });
});

test("first run without a vault shows the vault screen", async () => {
  const userData = mkdtempSync(join(tmpdir(), "postapad-e2e-ud-"));
  const { app, page, errors } = await launch(userData, null);
  try {
    await expect(page.getByTestId("vault-screen")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("vault-open-folder")).toBeVisible();
    await expect(page.getByTestId("vault-use-default")).toContainText("Documents");
    await expect(page.getByTestId("new-note")).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await app.close();
    rmSync(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("a markdown file handed to the app from outside the vault is offered as an import", async () => {
  const userData = mkdtempSync(join(tmpdir(), "postapad-e2e-ud-"));
  const vault = mkdtempSync(join(tmpdir(), "postapad-e2e-notes-"));
  const outside = mkdtempSync(join(tmpdir(), "postapad-e2e-outside-"));
  const original = "# Opened from outside\n\nBody text 한글\n";
  const file = join(outside, "from-outside.md");
  writeFileSync(file, original);
  const { app, page, errors } = await launch(userData, vault, [file]);
  try {
    await expect(page.getByTestId("new-note")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("toast")).toContainText("Import as a new note", {
      timeout: 30_000,
    });
    expect(mdFiles(vault)).toEqual([]);
    await page.getByTestId("toast-action").click();
    await expect
      .poll(() => mdFiles(vault).map((f) => readFileSync(join(vault, f), "utf8")), {
        timeout: 15_000,
      })
      .toEqual([expect.stringContaining("Body text 한글")]);
    // The original is only read, never written.
    expect(readFileSync(file, "utf8")).toBe(original);
    expect(errors).toEqual([]);
  } finally {
    await app.close();
    rmSync(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    rmSync(vault, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    rmSync(outside, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
