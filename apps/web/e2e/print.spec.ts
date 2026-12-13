import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Printing a note: File > Print… and Ctrl/Cmd+P open the dialog; the three ways of printing linked notes (this note
// only, linked notes after it, embedded notes written out in place) give the expected text in the expected order;
// the print root is the only thing the print stylesheet shows; nothing is requested from outside the app; and
// "export with embedded notes" gives the flattened text with the frontmatter byte for byte.

interface Hook {
  setBody(id: string, body: string): Promise<void>;
  ids(): string[];
  text(id: string): Promise<string>;
}
const setBody = (page: Page, id: string, body: string) =>
  page.evaluate(
    ([i, b]) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.setBody(i!, b!),
    [id, body],
  );
const current = (page: Page) =>
  page.locator("[data-testid=note-row] .note-open[aria-current=true]");

async function newNote(page: Page, body: string): Promise<string> {
  const before = await page.locator("[data-testid=note-row]").count();
  await page.getByTestId("new-note").click();
  await expect(page.getByTestId("note-row")).toHaveCount(before + 1);
  const ids = await page.evaluate(() =>
    (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.ids(),
  );
  const id = ids[ids.length - 1]!;
  await setBody(page, id, body);
  return id.toUpperCase();
}

/** What the print root held when window.print was called, section by section (a stand-in for the print dialog). */
const printed = (page: Page) =>
  page.evaluate(() => (window as unknown as { __printed: string[] | null }).__printed);

let alpha = "";
let gamma = "";
let beta = "";
const requests: string[] = [];

test.beforeEach(async ({ page }) => {
  requests.length = 0;
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.protocol.startsWith("http") && u.hostname !== "localhost") requests.push(r.url());
  });
  await page.addInitScript(() => {
    const w = window as unknown as { __postapadE2E: boolean; __printed: string[] | null };
    w.__postapadE2E = true;
    w.__printed = null;
    window.print = () => {
      const root = document.getElementById("postapad-print-root");
      w.__printed = root
        ? [...root.querySelectorAll("section")].map((s) =>
            [...s.querySelectorAll("h1,h2,h3,h4,h5,h6,p,li")]
              .filter((e) => e.querySelector("p,li") === null)
              .map((e) => (e.textContent ?? "").trim())
              .join(" "),
          )
        : [];
    };
  });
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis && "__postapadEditor" in window);
  alpha = await newNote(page, "# Alpha\n\nAlpha line one\n");
  gamma = await newNote(page, "# Gamma\n\nGamma body\n");
  beta = await newNote(
    page,
    `# Beta\n\nintro\n\n![[${alpha}|Alpha]]\n\nsee [[${gamma}|Gamma]] too\n`,
  );
  await expect(current(page)).toContainText("Beta");
  await expect(page.getByTestId("mode-formatted")).toBeVisible();
});

async function openPrint(page: Page): Promise<void> {
  await page.getByRole("menuitem", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: "Print…" }).click();
  await expect(page.getByTestId("print-dialog")).toBeVisible();
}

test("File > Print… and Ctrl/Cmd+P open the dialog; Esc and a click outside close it", async ({
  page,
}) => {
  const dialog = page.getByTestId("print-dialog");
  await openPrint(page);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  const mod = (await page.evaluate(() => /Mac/i.test(navigator.platform))) ? "Meta" : "Control";
  await page.locator(".editor-host .cm-content").click();
  await page.keyboard.press(`${mod}+p`);
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId("command-palette")).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await openPrint(page);
  // Keyboard: the radio group takes the arrows, Tab reaches the buttons.
  await page.getByTestId("print-linked-inline").focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByTestId("print-linked-after")).toBeChecked();
  await page.mouse.click(4, 4);
  await expect(dialog).toBeHidden();
  expect(await printed(page)).toBeNull();
});

test("as one document: embedded notes are written out in place, nothing is appended", async ({
  page,
}) => {
  await openPrint(page);
  await page.getByTestId("print-linked-inline").check();
  await page.getByTestId("print-run").click();
  await expect.poll(() => printed(page)).not.toBeNull();
  const sections = (await printed(page))!;
  expect(sections).toHaveLength(1);
  expect(sections[0]).toBe("Beta intro Alpha Alpha line one see Gamma too");
});

test("linked notes after: the note, then the notes it embeds and links, once each, in order", async ({
  page,
}) => {
  await openPrint(page);
  await page.getByTestId("print-linked-after").check();
  await page.getByTestId("print-run").click();
  await expect.poll(() => printed(page)).not.toBeNull();
  const sections = (await printed(page))!;
  expect(sections).toHaveLength(3);
  expect(sections[0]).toBe("Beta intro Alpha see Gamma too");
  expect(sections[1]).toBe("Alpha Alpha line one");
  expect(sections[2]).toBe("Gamma Gamma body");
});

test("this note only: embedded notes stay as links", async ({ page }) => {
  await openPrint(page);
  await page.getByTestId("print-linked-none").check();
  await page.getByTestId("print-run").click();
  await expect.poll(() => printed(page)).not.toBeNull();
  expect(await printed(page)).toEqual(["Beta intro Alpha see Gamma too"]);
});

test("the options are remembered and the title and date can be added", async ({ page }) => {
  await openPrint(page);
  await page.getByTestId("print-linked-none").check();
  await page.getByTestId("print-date-option").check();
  await page.keyboard.press("Escape");
  await openPrint(page);
  await expect(page.getByTestId("print-linked-none")).toBeChecked();
  await expect(page.getByTestId("print-date-option")).toBeChecked();
  await page.getByTestId("print-run").click();
  await expect.poll(() => printed(page)).not.toBeNull();
  await expect(page.locator("#postapad-print-root .print-date")).toHaveCount(1);
});

test("the print stylesheet shows only the print root, in black on white, and nothing was requested", async ({
  page,
}) => {
  await openPrint(page);
  await page.getByTestId("print-run").click();
  await expect.poll(() => printed(page)).not.toBeNull();
  await page.emulateMedia({ media: "print" });
  const root = page.locator("#postapad-print-root");
  await expect(root).toBeVisible();
  await expect(page.locator("#app")).toBeHidden();
  await expect(root).toContainText("Alpha line one");
  expect(await root.evaluate((e) => getComputedStyle(e).color)).toBe("rgb(0, 0, 0)");
  await page.emulateMedia({ media: "screen" });
  await expect(root).toBeHidden();
  await expect(page.locator("#app")).toBeVisible();
  expect(requests).toEqual([]);
});

test("export with embedded notes keeps the frontmatter and writes the notes out in place", async ({
  page,
}) => {
  const stored = await page.evaluate(
    (i) => (globalThis as unknown as { __postapadTest: Hook }).__postapadTest.text(i),
    beta,
  );
  await page.getByRole("menuitem", { name: "File", exact: true }).click();
  const [dl] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("menuitem", { name: /Export with embedded notes/ }).click(),
  ]);
  const { readFile } = await import("node:fs/promises");
  const out = await readFile((await dl.path())!, "utf8");
  const body = "# Beta\n\nintro\n\n![[";
  const at = stored.indexOf(body);
  expect(out.slice(0, at)).toBe(stored.slice(0, at));
  expect(out.slice(at)).toBe(
    `# Beta\n\nintro\n\n# Alpha\n\nAlpha line one\n\nsee [[${gamma}|Gamma]] too\n`,
  );
});
