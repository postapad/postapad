#!/usr/bin/env node
// Design screenshots: captures the main surfaces of the web app in every UI style and theme so a designer can
// review the whole product visually, and so the set can be regenerated after any design change.
//
// It drives the real UI of a running build (no test hooks), seeds its own neutral sample notes through the file
// import and the group/label dialogs (never anything from a samples folder), turns the roaming cat off, waits for
// fonts and animations, and writes INDEX.md next to the PNGs (file, surface, style, theme, viewport, remarks).
//
// Run against a local production build:
//   npm run build --workspace @postapad/web
//   npx vite preview --port 4173 --strictPort    (inside apps/web)
//   npm run design:shots
// Run against the deployed site:
//   node scripts/design-shots.mjs --url https://postapad.isaack.dev/ --out ./design-shots
// Options:
//   --url <base>          app address (default http://localhost:4173/)
//   --out <dir>           output folder (default design-shots/ at the repo root)
//   --styles a,b          UI styles (default cubical,classic)
//   --themes a,b          themes (default light,dark)
//   --only <text>         only shots whose name contains the text (repeat or comma-separate for several)
//
// Adding a shot: append an entry to SHOTS below. `name` becomes <style>-<name>-<theme>.png, `viewport` picks a
// profile from VIEWPORTS, `surface` is the one-line description for INDEX.md, `run(ctx)` opens the surface through
// the UI and ends with `await ctx.snap()` (so a failed step never saves a wrong image), and the optional
// `cleanup(ctx)` returns the app to the plain note view. Shots of one viewport run in list order in one session.
//
// A shot that fails reports which one and which selector, the rest continue, and the exit code is 1.

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const opts = {
    url: "http://localhost:4173/",
    out: path.join(repoRoot, "design-shots"),
    styles: ["cubical", "classic"],
    themes: ["light", "dark"],
    only: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!key.startsWith("--") || value === undefined) throw new Error(`Bad argument: ${key}`);
    i++;
    if (key === "--url") opts.url = value.endsWith("/") ? value : value + "/";
    else if (key === "--out") opts.out = path.resolve(value);
    else if (key === "--styles") opts.styles = value.split(",");
    else if (key === "--themes") opts.themes = value.split(",");
    else if (key === "--only") opts.only.push(...value.split(","));
    else throw new Error(`Unknown option: ${key}`);
  }
  return opts;
}

const VIEWPORTS = {
  desktop: { label: "1440x900", width: 1440, height: 900 },
  narrow: { label: "900x700", width: 900, height: 700 },
  phone: { label: "390x844 (touch)", width: 390, height: 844, isMobile: true, hasTouch: true },
};

// --- neutral sample notes (imported as files; ids make the [[links]] resolve) ---------------------------------

const pad = (n) => String(n).padStart(2, "0");
const day = (offset) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const ID = (n) => `01JFD3Q8ZK7W2N5V9XGMRT4B0${n}`;
const LABELS = ["important", "work", "idea", "personal"]; // the first three rename the built-in defaults
const GROUPS = {
  "Project plan": "Work",
  "Meeting notes": "Work",
  Groceries: "Personal",
  "Reading list": "Personal",
  "Trip ideas": "Personal",
};

const NOTES = {
  "Project plan": `---
id: ${ID(1)}
topics: [roadmap, atlas]
due: ${day(14)}
color: yellow
---
# Project plan

Ship the Atlas release by **${day(14)}** with the whole team aligned. See [[${ID(2)}|Meeting notes]] and [[${ID(3)}|Reading list]] for background.

## Goals

- Faster sync across devices
- Cleaner onboarding for new users
- Fewer crashes in the editor

## Tasks

- [x] Draft the roadmap
- [x] Review budget with finance
- [ ] Write the migration guide 📅 ${day(3)}
- [ ] Prepare demo for stakeholders 📅 ${day(-2)}
- [ ] Schedule retro

## Schedule

| Phase | Owner | Status |
| --- | --- | --- |
| Design | Mina | Done |
| Build | Joon | In progress |
| Launch | Sam | Planned |

## Snippet

\`\`\`js
function greet(name) {
  return "Hello, " + name;
}
\`\`\`

> Keep it simple, ship it small.

[important] [work] Final review 📅 ${day(14)}
`,
  "Meeting notes": `---
id: ${ID(2)}
topics: [roadmap]
color: blue
---
# Meeting notes

[work] Weekly sync

## Attendees
Mina, Joon, Sam

## Decisions
- Move launch to next sprint
- [ ] Send summary to the team 📅 ${day(1)}

Back to [[${ID(1)}|Project plan]].
`,
  "Reading list": `---
id: ${ID(3)}
topics: [books]
color: green
---
# Reading list

[personal]

- *The Pragmatic Programmer*
- *Designing Data-Intensive Applications*
- [x] *Refactoring*
- [ ] *A Philosophy of Software Design*
`,
  Groceries: `---
id: ${ID(4)}
color: orange
---
# Groceries

[personal]

- [ ] Oat milk
- [ ] Eggs
- [ ] Spinach
- [x] Coffee beans
`,
  "Trip ideas": `---
id: ${ID(5)}
topics: [travel]
color: pink
---
# Trip ideas

Spring trip shortlist: Lisbon, Kyoto, Reykjavik.

Book flights 📅 ${day(30)}
`,
  "Recipe - Pasta": `---
id: ${ID(6)}
topics: [food]
color: teal
---
# Recipe - Pasta

## Ingredients
- 200 g spaghetti
- 2 cloves garlic
- Olive oil, chili flakes

## Steps
1. Boil the pasta.
2. Fry garlic in oil.
3. Toss together and serve.
`,
  Ideas: `---
id: ${ID(7)}
color: purple
---
# Ideas

[idea] A small widget for the dashboard.

~~[idea]~~ Dark launch screen (done)
`,
};

// --- page helpers ------------------------------------------------------------------------------------------------

const T = 10_000; // every UI wait; a missing selector fails the shot within this time

async function settle(page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    const finite = document
      .getAnimations()
      .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity);
    await Promise.race([
      Promise.all(finite.map((a) => a.finished.catch(() => undefined))),
      new Promise((r) => setTimeout(r, 3000)),
    ]);
  });
  await page.waitForTimeout(400);
}

async function openApp(page, url) {
  await page.goto(url);
  await page.getByTestId("editor-pane").waitFor({ timeout: 30_000 });
  await settle(page);
}

async function seed(page, url) {
  await openApp(page, url);
  await menu(page, "labels", "label.manage");
  const dialog = page.getByTestId("labels-dialog");
  const names = dialog.getByTestId("label-name");
  for (let i = 0; i < 3; i++) {
    await names.nth(i).fill(LABELS[i], { timeout: T });
    await names.nth(i).blur();
    await page.waitForTimeout(200);
  }
  await dialog.getByTestId("label-new-name").fill(LABELS[3], { timeout: T });
  await dialog.getByTestId("label-add").click({ timeout: T });
  await page.waitForTimeout(300);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  await page.getByTestId("import-input").setInputFiles(
    Object.entries(NOTES).map(([name, text]) => ({
      name: `${name}.md`,
      mimeType: "text/markdown",
      buffer: Buffer.from(text, "utf8"),
    })),
  );
  await page
    .getByTestId("io-status")
    .filter({ hasText: "Imported 7 of 7" })
    .waitFor({ timeout: 30_000 });
  for (const g of ["Work", "Personal"]) {
    await page.getByTestId("group-new").click({ timeout: T });
    await page.getByTestId("group-name-input").fill(g, { timeout: T });
    await page.getByTestId("group-name-dialog-confirm").click({ timeout: T });
    await page.waitForTimeout(300);
  }
  for (const [note, group] of Object.entries(GROUPS)) {
    await noteRow(page, note).click({ button: "right", timeout: T });
    await page.getByTestId("note-menu-move").click({ timeout: T });
    await page.getByTestId("group-target").selectOption(group, { timeout: T });
    await page.getByTestId("move-note-dialog-confirm").click({ timeout: T });
    await page.waitForTimeout(400);
  }
  // Dismiss the import status line, and wait for the offline badge to settle so it never reads "Preparing offline".
  await page.evaluate(() => {
    for (const b of document.querySelectorAll("button"))
      if (b.textContent?.trim() === "Close" && b.closest("[data-testid=sidebar]")) b.click();
  });
  await page
    .getByText("Ready offline")
    .first()
    .waitFor({ timeout: 60_000 })
    .catch(() => undefined);
}

const noteRow = (page, title) => page.getByTestId("note-row").filter({ hasText: title }).first();
const menu = async (page, m, command) => {
  // Phones show one "Menu" button; it opens the list of menu titles first.
  const phone = page.getByTestId("menu-phone");
  if ((await phone.isVisible()) && (await phone.getAttribute("aria-expanded")) !== "true")
    await phone.click({ timeout: T });
  await page.getByTestId(`menu-${m}`).click({ timeout: T });
  if (command) await page.getByTestId(`cmd-${command}`).click({ timeout: T });
};
const esc = async (page) => {
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
};
const openNote = async (page, title) => {
  await noteRow(page, title).click({ timeout: T });
  await page.waitForTimeout(600);
};
const dialogShot = async (ctx, command, menuName, testid, wait = 800) => {
  await menu(ctx.page, menuName, command);
  await ctx.page.getByTestId(testid).waitFor({ state: "visible", timeout: T });
  await ctx.page.waitForTimeout(wait);
  await ctx.snap();
};
const closeDialogs = async (page) => {
  await esc(page);
  await esc(page);
};

async function boardCards(ctx) {
  const { page } = ctx;
  if (!ctx.state.boardFilled) {
    for (const t of ["Project plan", "Meeting notes", "Reading list", "Groceries", "Ideas"]) {
      await noteRow(page, t).click({ button: "right", timeout: T });
      await page.getByTestId("note-menu-board").click({ timeout: T });
      await page.waitForTimeout(300);
    }
    ctx.state.boardFilled = true;
  }
  await page.getByTestId("board-toggle").click({ timeout: T });
  await page.getByTestId("board").waitFor({ timeout: T });
  await page.waitForTimeout(800);
}

// --- the shots ---------------------------------------------------------------------------------------------------

/** @type {Array<{name: string, viewport: keyof typeof VIEWPORTS, surface: string, fresh?: boolean, run: (ctx: any) => Promise<void>, cleanup?: (ctx: any) => Promise<void>}>} */
const SHOTS = [
  {
    name: "01-empty",
    viewport: "desktop",
    fresh: true,
    surface: "First run: empty vault",
    run: (c) => c.snap(),
  },
  {
    name: "02-main-markdown",
    viewport: "desktop",
    surface: "Main window, sidebar + note list + editor, Markdown mode",
    run: async (c) => {
      await openNote(c.page, "Project plan");
      await c.page.getByTestId("mode-markdown").click({ timeout: T });
      await c.snap();
    },
    cleanup: (c) => c.page.getByTestId("mode-formatted").click({ timeout: T }),
  },
  {
    name: "03-main-formatted",
    viewport: "desktop",
    surface: "Main window, Formatted (live preview) mode, rich note",
    run: async (c) => {
      await openNote(c.page, "Project plan");
      await c.page.getByTestId("mode-formatted").click({ timeout: T });
      await c.snap();
    },
  },
  {
    name: "03-main-wysiwyg",
    viewport: "desktop",
    surface: "Main window, WYSIWYG mode, rich note",
    run: async (c) => {
      await openNote(c.page, "Project plan");
      await c.page.getByTestId("mode-full").click({ timeout: T });
      await c.snap();
    },
    cleanup: (c) => c.page.getByTestId("mode-formatted").click({ timeout: T }),
  },
  {
    name: "04-menu-file",
    viewport: "desktop",
    surface: "Menubar, File menu open",
    run: async (c) => {
      await menu(c.page, "file");
      await c.snap();
    },
    cleanup: esc,
  },
  {
    name: "04-menu-view",
    viewport: "desktop",
    surface: "Menubar, View menu open",
    run: async (c) => {
      await menu(c.page, "view");
      await c.snap();
    },
  },
  {
    name: "04-note-context-menu",
    viewport: "desktop",
    surface: "Note list context menu",
    run: async (c) => {
      await noteRow(c.page, "Ideas").click({ button: "right", timeout: T });
      await c.page.getByTestId("note-menu").waitFor({ timeout: T });
      await c.snap();
    },
    cleanup: esc,
  },
  {
    name: "05-panel-outline",
    viewport: "desktop",
    surface: "Outline side panel (Meeting notes)",
    run: async (c) => {
      await openNote(c.page, "Meeting notes");
      await menu(c.page, "view", "view.outline");
      await c.snap();
    },
    cleanup: (c) => menu(c.page, "view", "view.outline"),
  },
  {
    name: "05-panel-properties",
    viewport: "desktop",
    surface: "Properties side panel (Project plan)",
    run: async (c) => {
      await openNote(c.page, "Project plan");
      await menu(c.page, "view", "view.toggleProperties");
      await c.snap();
    },
    cleanup: (c) => menu(c.page, "view", "view.toggleProperties"),
  },
  {
    name: "05-panel-backlinks",
    viewport: "desktop",
    surface: "Backlinks side panel (Meeting notes, linked from Project plan)",
    run: async (c) => {
      await openNote(c.page, "Meeting notes");
      await menu(c.page, "view", "view.toggleBacklinks");
      await c.snap();
    },
    cleanup: (c) => menu(c.page, "view", "view.toggleBacklinks"),
  },
  {
    name: "05-panels-all",
    viewport: "desktop",
    surface: "Properties + outline + backlinks open together",
    run: async (c) => {
      await openNote(c.page, "Meeting notes");
      await menu(c.page, "view", "view.toggleProperties");
      await menu(c.page, "view", "view.outline");
      await menu(c.page, "view", "view.toggleBacklinks");
      await c.snap();
    },
    cleanup: async (c) => {
      await menu(c.page, "view", "view.toggleProperties");
      await menu(c.page, "view", "view.outline");
      await menu(c.page, "view", "view.toggleBacklinks");
    },
  },
  {
    name: "06-board",
    viewport: "desktop",
    surface: "Sticky board with stickers and link arrows",
    run: async (c) => {
      const { page } = c;
      await boardCards(c);
      const from = page.getByTestId("board-card").filter({ hasText: /^\s*Reading list/ });
      await from.hover({ timeout: T });
      const h = await from.getByTestId("board-connect").boundingBox();
      const to = await page
        .getByTestId("board-card")
        .filter({ hasText: /^\s*Groceries/ })
        .boundingBox();
      if (!h || !to) throw new Error("board-connect handle or target card has no box");
      await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
      await page.mouse.down();
      await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
      await page.mouse.up();
      await page.getByTestId("board-edge").first().waitFor({ state: "attached", timeout: T });
      await page.mouse.move(700, 880);
      await page
        .getByTestId("toast")
        .waitFor({ state: "hidden", timeout: 15_000 })
        .catch(() => undefined);
      await c.snap();
    },
    cleanup: async (c) => {
      await c.page.getByTestId("board-toggle").click({ timeout: T });
      await c.page.waitForTimeout(500);
    },
  },
  ...[
    ["07-calendar", "open-calendar", "Calendar view"],
    ["07-due", "open-due", "Due view"],
    ["08-dashboard", "open-dashboard", "Dashboard view"],
    ["09-labels-view", "open-labels", "Labels from all notes"],
    ["09-checkboxes-view", "open-checkboxes", "Checkboxes from all notes"],
    ["09-graph", "open-graph", "Network graph of notes"],
    ["09-recent", "open-recent", "Recent changes"],
    ["09-links", "open-links", "Link maintenance"],
  ].map(([name, testid, surface]) => ({
    name,
    viewport: "desktop",
    surface,
    run: async (c) => {
      await c.page.getByTestId(testid).click({ timeout: T });
      // The view bar can shift when the view opens (the dashboard hides the sidebar); move the pointer off it so a
      // stale hover does not look like a second selected tab.
      await c.page.mouse.move(700, 880);
      await c.page.waitForTimeout(1200);
      await c.snap();
    },
    cleanup: (c) => openNote(c.page, "Project plan"),
  })),
  {
    name: "09-split",
    viewport: "desktop",
    surface: "Note split by heading",
    run: async (c) => {
      await openNote(c.page, "Project plan");
      await c.page.getByTestId("open-split").click({ timeout: T });
      await c.page.waitForTimeout(1000);
      await c.snap();
    },
    cleanup: (c) => openNote(c.page, "Project plan"),
  },
  ...[
    ["09-settings-appearance", "settings-theme", "Settings dialog, Appearance section"],
    ["09-settings-notes", "settings-sort", "Settings dialog scrolled to the Notes section"],
    ["09-settings-bottom", "settings-embeds", "Settings dialog scrolled to its end"],
  ].map(([name, anchor, surface]) => ({
    name,
    viewport: "desktop",
    surface,
    run: async (c) => {
      await menu(c.page, "file", "app.settings");
      const dialog = c.page.getByTestId("settings-dialog");
      await dialog.getByTestId(anchor).scrollIntoViewIfNeeded({ timeout: T });
      await c.page.waitForTimeout(600);
      await c.snap();
    },
    cleanup: closeDialogs,
  })),
  {
    name: "10-search-results",
    viewport: "desktop",
    surface: "Note search with a query",
    run: async (c) => {
      await c.page.getByTestId("note-search").fill("plan", { timeout: T });
      await c.snap();
    },
    cleanup: (c) => c.page.getByTestId("note-search").fill("", { timeout: T }),
  },
  {
    name: "10-search-help",
    viewport: "desktop",
    surface: "Search operator help",
    run: async (c) => {
      await c.page.getByTestId("search-help-toggle").click({ timeout: T });
      await c.snap();
    },
    cleanup: (c) => c.page.getByTestId("search-help-toggle").click({ timeout: T }),
  },
  {
    name: "10-command-palette",
    viewport: "desktop",
    surface: "Command palette with a query",
    run: async (c) => {
      await c.page.keyboard.press("Control+k");
      await c.page
        .getByTestId("command-palette")
        .getByRole("combobox")
        .fill("note", { timeout: T });
      await c.page.waitForTimeout(400);
      await c.snap();
    },
    cleanup: closeDialogs,
  },
  {
    name: "10-print-dialog",
    viewport: "desktop",
    surface: "Print dialog",
    run: (c) => dialogShot(c, "file.print", "file", "print-dialog"),
    cleanup: closeDialogs,
  },
  {
    name: "10-update-dialog",
    viewport: "desktop",
    surface: "Update dialog (Help > Check for updates)",
    run: async (c) => {
      await menu(c.page, "help", "help.checkUpdates");
      await c.page.getByTestId("update-dialog").waitFor({ state: "visible", timeout: T });
      await c.page.getByTestId("update-status").waitFor({ timeout: 20_000 });
      c.meta.version = (await c.page.getByTestId("update-status").innerText()).trim();
      await c.page.waitForTimeout(1500);
      await c.snap();
    },
    cleanup: closeDialogs,
  },
  {
    name: "10-profiles-dialog",
    viewport: "desktop",
    surface: "Profiles dialog",
    run: (c) => dialogShot(c, "profile.manage", "file", "profiles-dialog"),
    cleanup: closeDialogs,
  },
  {
    name: "10-shortcuts-dialog",
    viewport: "desktop",
    surface: "Keyboard shortcuts dialog",
    run: (c) => dialogShot(c, "help.shortcuts", "help", "shortcuts-dialog"),
    cleanup: closeDialogs,
  },
  {
    name: "10-note-color-dialog",
    viewport: "desktop",
    surface: "Note color and shape dialog",
    run: (c) => dialogShot(c, "note.style", "notes", "note-style-dialog"),
    cleanup: closeDialogs,
  },
  {
    name: "10-note-history-dialog",
    viewport: "desktop",
    surface: "Note history dialog",
    run: (c) => dialogShot(c, "note.history", "notes", "history-dialog"),
    cleanup: closeDialogs,
  },
  {
    name: "10-label-definitions-dialog",
    viewport: "desktop",
    surface: "Label definitions dialog",
    run: (c) => dialogShot(c, "label.manage", "labels", "labels-dialog"),
    cleanup: closeDialogs,
  },
  {
    name: "10-date-picker",
    viewport: "desktop",
    surface: "Date picker (set due date of the note)",
    run: (c) => dialogShot(c, "date.setNoteDue", "notes", "date-picker"),
    cleanup: closeDialogs,
  },
  {
    name: "11-cat-on",
    viewport: "desktop",
    surface: "Main window with the roaming cat switched on",
    run: async (c) => {
      await menu(c.page, "view", "view.toggleCat");
      await c.page.waitForTimeout(3500);
      await c.snap();
    },
    cleanup: (c) => menu(c.page, "view", "view.toggleCat"),
  },
  {
    name: "13-narrow-main",
    viewport: "narrow",
    surface: "Narrow desktop window, Formatted mode",
    run: async (c) => {
      await openNote(c.page, "Project plan");
      await c.snap();
    },
  },
  {
    name: "13-narrow-menu",
    viewport: "narrow",
    surface: "Narrow desktop window, View menu open",
    run: async (c) => {
      await menu(c.page, "view");
      await c.snap();
    },
  },
  {
    name: "12-phone-list",
    viewport: "phone",
    surface:
      "Phone: note list with the open note selected (its row shows the touch actions button)",
    run: async (c) => {
      // Opening a note closes the drawer on a phone; reopen it so the selected row is in the picture.
      await noteRow(c.page, "Project plan").click({ timeout: T });
      await c.page.waitForTimeout(500);
      await c.page.getByTestId("sidebar-toggle").click({ timeout: T });
      await c.page.waitForTimeout(800);
      await c.snap();
    },
  },
  {
    name: "12-phone-editor",
    viewport: "phone",
    surface: "Phone: editor",
    run: async (c) => {
      await c.page.getByTestId("note-row").first().click({ timeout: T });
      await c.page.waitForTimeout(800);
      await c.snap();
    },
  },
  {
    name: "12-phone-menu",
    viewport: "phone",
    surface: "Phone: View menu open",
    run: async (c) => {
      await menu(c.page, "view");
      await c.snap();
    },
    // The first Escape closes the View list, the second the phone menu sheet.
    cleanup: closeDialogs,
  },
  {
    name: "12-phone-dashboard",
    viewport: "phone",
    surface: "Phone: dashboard view",
    run: async (c) => {
      // The phone view bar shows only a few tabs, so open the dashboard from the command palette.
      await c.page.keyboard.press("Control+k");
      await c.page
        .getByTestId("command-palette")
        .getByRole("combobox")
        .fill("Show the notes dashboard", { timeout: T });
      await c.page.keyboard.press("Enter");
      await c.page.waitForTimeout(1200);
      await c.snap();
    },
  },
];

// --- runner --------------------------------------------------------------------------------------------------------

async function newSession(browser, opts, style, theme, viewport, seeded) {
  const vp = VIEWPORTS[viewport];
  const context = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    deviceScaleFactor: 1,
    isMobile: vp.isMobile ?? false,
    hasTouch: vp.hasTouch ?? false,
    reducedMotion: "no-preference",
  });
  await context.addInitScript(
    ([s, th]) => {
      try {
        const k = "postapad:settings";
        const cur = JSON.parse(localStorage.getItem(k) ?? "{}");
        localStorage.setItem(
          k,
          JSON.stringify({ ...cur, cat: false, uiStyle: s, theme: th, accent: "mono" }),
        );
      } catch {
        /* storage unavailable in this frame */
      }
    },
    [style, theme],
  );
  const page = await context.newPage();
  const problems = [];
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(`console error: ${m.text().slice(0, 120)}`);
  });
  page.on("pageerror", (e) => problems.push(`page error: ${String(e).slice(0, 120)}`));
  if (seeded) await seed(page, opts.url);
  else await openApp(page, opts.url);
  return { context, page, problems };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  await mkdir(opts.out, { recursive: true });
  const wanted = SHOTS.filter(
    (s) => opts.only.length === 0 || opts.only.some((o) => s.name.includes(o)),
  );
  const rows = [];
  const failures = [];
  const results = [];
  const meta = {};
  const browser = await chromium.launch({ headless: true });
  try {
    for (const style of opts.styles) {
      for (const theme of opts.themes) {
        for (const viewport of Object.keys(VIEWPORTS)) {
          const shots = wanted.filter((s) => s.viewport === viewport);
          const plain = shots.filter((s) => s.fresh);
          const seededShots = shots.filter((s) => !s.fresh);
          for (const [list, seeded] of [
            [plain, false],
            [seededShots, true],
          ]) {
            if (list.length === 0) continue;
            let session;
            try {
              session = await newSession(browser, opts, style, theme, viewport, seeded);
            } catch (e) {
              for (const s of list)
                failures.push(
                  `${style}-${s.name}-${theme}: session setup failed: ${String(e).split("\n")[0]}`,
                );
              continue;
            }
            const state = {};
            for (const shot of list) {
              const file = `${style}-${shot.name}-${theme}.png`;
              const id = file.replace(/\.png$/, "");
              let saved = false;
              session.problems.length = 0;
              const ctx = {
                page: session.page,
                state,
                meta,
                snap: async () => {
                  await settle(session.page);
                  const notes = [...new Set(session.problems)];
                  const overflow = await session.page.evaluate(
                    () => document.documentElement.scrollWidth > window.innerWidth + 1,
                  );
                  if (overflow) notes.push("page scrolls horizontally");
                  await session.page.screenshot({ path: path.join(opts.out, file) });
                  rows.push({
                    file,
                    surface: shot.surface,
                    style,
                    theme,
                    viewport: VIEWPORTS[viewport].label,
                    notes,
                  });
                  saved = true;
                },
              };
              try {
                await shot.run(ctx);
                if (!saved) throw new Error("shot never called snap()");
                results.push(`PASS ${id}`);
              } catch (e) {
                const msg = String(e.message ?? e)
                  .split("\n")
                  .slice(0, 3)
                  .join(" | ")
                  .slice(0, 300);
                results.push(`FAIL ${id}: ${msg}`);
                failures.push(`${id}: ${msg}`);
              }
              try {
                await (shot.cleanup ?? (async () => undefined))(ctx);
              } catch {
                await closeDialogs(session.page).catch(() => undefined);
              }
            }
            await session.context.close();
          }
        }
      }
    }
  } finally {
    await browser.close();
  }

  rows.sort((a, b) => a.style.localeCompare(b.style) || a.file.localeCompare(b.file));
  const lines = [
    "# Design screenshots",
    "",
    `Source: ${opts.url}${meta.version ? ` (${meta.version})` : ""}`,
    `Generated: ${new Date().toISOString()} by scripts/design-shots.mjs. Remarks are detected automatically (console errors, horizontal page scroll) and are not a design review.`,
    "",
  ];
  for (const style of opts.styles) {
    const own = rows.filter((r) => r.style === style);
    if (own.length === 0) continue;
    lines.push(
      `## Style: ${style}`,
      "",
      "| File | Surface | Theme | Viewport | Remarks |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const r of own)
      lines.push(
        `| ${r.file} | ${r.surface} | ${r.theme} | ${r.viewport} | ${r.notes.join("; ") || "-"} |`,
      );
    lines.push("");
  }
  if (failures.length > 0) lines.push("## Failed shots", "", ...failures.map((f) => `- ${f}`), "");
  await writeFile(path.join(opts.out, "INDEX.md"), lines.join("\n"));

  console.log(results.join("\n"));
  console.log(`\n${rows.length} images written to ${opts.out}, ${failures.length} failed.`);
  if (failures.length > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
