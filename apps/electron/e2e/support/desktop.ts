import {
  _electron as electron,
  expect,
  test as base,
  type ElectronApplication,
  type Page,
} from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Shared setup for the desktop suite: a fresh app with its own user-data folder and vault folder per test, the
// web build's test hook switched on (the e2e web build is made with VITE_E2E=1), and a check that no scenario
// logs a console error, a CSP violation or a request to anything but app://.

export const appDir = resolve(__dirname, "..", "..");

export interface Hook {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
  text(id: string): Promise<string>;
  indexed(): boolean;
  /** Stored rev of a note (empty until the note has been saved once). */
  rev(id: string): Promise<string>;
  createInGroup(group: string, title: string): Promise<string>;
  blob(id: string, name: string): Promise<number[] | null>;
  blobNames(id: string): Promise<string[]>;
}

export interface Session {
  app: ElectronApplication;
  page: Page;
}

export interface Desktop extends Session {
  userData: string;
  vault: string;
  problems: string[];
  /** Closes the app and starts it again on the same user-data and vault folders. */
  relaunch(): Promise<Session>;
  /** Runs a hook function in the page. */
  hook<T, A = undefined>(fn: (h: Hook, a: A) => T | Promise<T>, arg?: A): Promise<T>;
}

/** Note file names directly in `dir`. */
export const mdFiles = (dir: string): string[] =>
  readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort();
/** Relative paths of every note file under the vault, sub-folders included, without the hidden folder. */
export function allMd(dir: string, rel = ""): string[] {
  return readdirSync(join(dir, rel), { withFileTypes: true })
    .flatMap((e) =>
      e.isDirectory()
        ? e.name.startsWith(".")
          ? []
          : allMd(dir, rel ? `${rel}/${e.name}` : e.name)
        : e.name.endsWith(".md")
          ? [rel ? `${rel}/${e.name}` : e.name]
          : [],
    )
    .sort();
}
export const readAll = (dir: string): string[] =>
  allMd(dir).map((f) => readFileSync(join(dir, f), "utf8"));
export const editor = (page: Page) => page.locator(".editor-host .cm-content");

async function start(
  userData: string,
  vault: string,
  problems: string[],
  extraEnv: Record<string, string>,
  extraArgs: readonly string[] = [],
): Promise<Session> {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    ...extraEnv,
    POSTAPAD_USER_DATA: userData,
    POSTAPAD_VAULT: vault,
  };
  const app = await electron.launch({ args: [appDir, ...extraArgs], env });
  const page = await app.firstWindow();
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(`console: ${m.text()}`);
  });
  page.on("pageerror", (e) => problems.push(`pageerror: ${String(e)}`));
  page.on("request", (r) => {
    if (!/^(app|blob|data):/.test(r.url())) problems.push(`request: ${r.url()}`);
  });
  await page.exposeFunction("__reportCsp", (msg: string) => problems.push(`csp: ${msg}`));
  const init = () => {
    (window as unknown as { __postapadE2E: boolean }).__postapadE2E = true;
    document.addEventListener("securitypolicyviolation", (e) => {
      (window as unknown as { __reportCsp: (m: string) => void }).__reportCsp(
        `${e.violatedDirective} blocked ${e.blockedURI}`,
      );
    });
  };
  // The first document has rendered its sidebar (the app-ready signal before the test hook is switched on).
  // Reload only after that, so the reload never cuts into the app's own boot.
  await page.getByTestId("new-note").waitFor({ state: "visible", timeout: 30_000 });
  await page.addInitScript(init);
  await reloadOnce(page);
  await appReady(page);
  return { app, page };
}

/** The app-ready signal: the test hook and the editor handle exist in the page. */
async function appReady(page: Page): Promise<void> {
  await page.waitForFunction(
    () => "__postapadTest" in globalThis && "__postapadEditor" in window,
    undefined,
    { timeout: 30_000 },
  );
}

/** Reloads the page; retries once, and only when the reload was aborted (net::ERR_ABORTED). */
async function reloadOnce(page: Page): Promise<void> {
  try {
    await page.reload({ waitUntil: "load" });
  } catch (err) {
    if (!String(err).includes("ERR_ABORTED")) throw err;
    await page.reload({ waitUntil: "load" });
  }
}

export const test = base.extend<{
  desktop: Desktop;
  /** Fills the vault folder before the app starts (for a scenario that opens an existing vault). */
  seedVault: { fill: (dir: string) => void } | null;
  /** Extra environment of the app (for example the loopback GitHub origin). */
  extraEnv: Record<string, string>;
  /** Extra command-line arguments of the app (for example `--safe-mode`). */
  extraArgs: string[];
}>({
  seedVault: [null, { option: true }],
  extraEnv: [{}, { option: true }],
  extraArgs: [[], { option: true }],
  desktop: async ({ seedVault, extraEnv, extraArgs }, use) => {
    const userData = mkdtempSync(join(tmpdir(), "postapad-e2e-ud-"));
    const vault = mkdtempSync(join(tmpdir(), "postapad-e2e-vault-"));
    const problems: string[] = [];
    seedVault?.fill(vault);
    const d = { userData, vault, problems } as Desktop;
    Object.assign(d, await start(userData, vault, problems, extraEnv, extraArgs));
    d.hook = (fn, arg) =>
      d.page.evaluate(
        `(${fn.toString()})(globalThis.__postapadTest, ${JSON.stringify(arg ?? null)})`,
      ) as Promise<never>;
    d.relaunch = async () => {
      await d.app.close();
      Object.assign(d, await start(userData, vault, problems, extraEnv, extraArgs));
      return d;
    };
    await use(d);
    expect(d.problems, "console errors, CSP violations, requests outside app://").toEqual([]);
    await d.app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    rmSync(vault, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  },
});

export { expect };

/** Creates a note through the UI; the new note is the last id the hook lists. Returns its id. */
export async function newNote(d: Desktop, body: string): Promise<string> {
  const before = await d.hook((h) => h.ids());
  await d.page.getByTestId("new-note").click();
  await expect(editor(d.page)).toHaveAttribute("contenteditable", "true");
  await expect.poll(async () => (await d.hook((h) => h.ids())).length).toBe(before.length + 1);
  const id = (await d.hook((h) => h.ids())).find((i) => !before.includes(i))!;
  await d.page.evaluate(
    ([i, b]) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.setBody(i!, b!),
    [id, body],
  );
  return id;
}

/** Waits until the note's text is saved, the stored rev is known and the background read has finished. */
export async function settled(d: Desktop, id: string): Promise<void> {
  await expect.poll(() => d.hook((h) => h.indexed())).toBe(true);
  await expect.poll(() => d.hook((h, i) => h.rev(i), id)).not.toBe("");
}

/** Kills the sidecar process the app spawned. */
export async function killSidecar(app: ElectronApplication): Promise<void> {
  const pid = await app.evaluate(() => process.pid);
  if (process.platform === "win32") {
    execFileSync("powershell.exe", [
      "-NoProfile",
      "-Command",
      `Get-CimInstance Win32_Process -Filter "ParentProcessId=${String(pid)} AND Name='postapad.exe'" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`,
    ]);
  } else {
    // -x matches the process name exactly: a command-line match would also hit Electron helpers whose arguments contain the repo path.
    execFileSync("pkill", ["-9", "-P", String(pid), "-x", "postapad"]);
  }
}

export interface Ed {
  getValue(): string;
  setValue(text: string): void;
  setSelection(from: number, to?: number): void;
}
export const edValue = (page: Page) =>
  page.evaluate(() => (window as unknown as { __postapadEditor: Ed }).__postapadEditor.getValue());
export const edSet = (page: Page, text: string) =>
  page.evaluate(
    (t) => (window as unknown as { __postapadEditor: Ed }).__postapadEditor.setValue(t),
    text,
  );
export const edSelect = (page: Page, at: number) =>
  page.evaluate(
    (p) => (window as unknown as { __postapadEditor: Ed }).__postapadEditor.setSelection(p),
    at,
  );

/** A note file's text as another program would write it. */
export const noteText = (id: string, body: string, extra = ""): string =>
  `---\nid: ${id}\ncreated: 2026-12-05T10:00:00+09:00\nupdated: 2026-12-05T10:00:00+09:00\n${extra}postapad: 1\n---\n${body}`;

/**
 * Makes the native save dialog answer at once with a file in `dir`, named as the app suggested (no dialog window).
 * The app's `saveFile` bridge then writes there; the files are found in `dir`.
 */
export async function saveDialogTo(app: ElectronApplication, dir: string): Promise<void> {
  await app.evaluate(({ dialog }, target) => {
    (dialog as unknown as { showSaveDialog: unknown }).showSaveDialog = (...args: unknown[]) => {
      const options = args[args.length - 1] as { defaultPath?: string };
      const name = (options.defaultPath ?? "file").split(/[\\/]/).pop();
      return Promise.resolve({ canceled: false, filePath: `${target}/${name}` });
    };
  }, dir);
}
