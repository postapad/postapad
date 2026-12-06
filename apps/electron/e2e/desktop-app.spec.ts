import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// The web app running as the desktop app: notes are files in the vault folder. Needs `npm run build` and
// `npm run build:web` first (the test:e2e:electron script does both).
const appDir = resolve(__dirname, "..");

const mdFiles = (dir: string): string[] => readdirSync(dir).filter((f) => f.endsWith(".md"));
const editor = (page: Page) => page.locator(".editor-host .cm-content");

async function launch(
  userData: string,
  vault: string | null,
): Promise<{ app: ElectronApplication; page: Page; errors: string[] }> {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    POSTAPAD_USER_DATA: userData,
  };
  if (vault) env.POSTAPAD_VAULT = vault;
  else delete env.POSTAPAD_VAULT;
  const app = await electron.launch({ args: [appDir], env });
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

  test("File menu offers the vault entries and Help checks the installer (off in a dev build)", async () => {
    await page.getByRole("menuitem", { name: "File", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: "Open vault folder…" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Switch vault" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Reveal in Explorer" })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByRole("menuitem", { name: "Help", exact: true }).click();
    await page.getByRole("menuitem", { name: "Check for updates" }).click();
    // No test feed is set, so this unpacked app makes no update request at all.
    await expect(page.getByTestId("update-status")).toHaveText(
      "Update checks are off in this development build.",
    );
    await expect(page.getByTestId("update-check")).toBeDisabled();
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
    // With no vault open a normal close does not finish; leave the process directly.
    await app.evaluate(({ app: a }) => a.exit(0)).catch(() => undefined);
    try {
      rmSync(userData, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 });
    } catch {
      /* the exiting process may still hold its log file; the OS temp folder is cleaned later */
    }
  }
});
