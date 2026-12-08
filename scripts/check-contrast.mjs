// WCAG contrast check of the design-token pairs, resolved in the REAL production build for every
// theme x accent x high-contrast combination. Text pairs need >= 4.5:1, UI pairs (focus ring, field outline) >= 3:1.
// Usage: npm run contrast:check   (builds @postapad/web, serves it with `vite preview` on CONTRAST_PORT, then checks)
// Note colour presets (--note-color-*) are checked too; a token that is not defined in a theme counts as a failure.
// Size tokens (--control-*, --border-w, --focus-w) are not colours and are never listed here.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.CONTRAST_PORT ?? 4178); // fixed, never 4173/4177 (E2E) so we never test another server
const BASE = `http://localhost:${PORT}/`;
const SETTINGS_KEY = "postapad:settings";

const TEXT = [
  ["--text", "--surface"],
  ["--text", "--surface-2"],
  ["--text", "--bg"],
  ["--text-muted", "--surface"],
  ["--text-muted", "--bg"],
  ["--text-muted", "--surface-2"],
  ["--text", "--surface-3"],
  ["--text-muted", "--surface-3"],
  ["--text-muted", "--surface-raised"],
  ["--text", "--surface-raised"],
  ["--text-subtle", "--surface"],
  ["--text-subtle", "--surface-2"],
  ["--text-subtle", "--surface-raised"],
  ["--toolbar-fg", "--toolbar-bg"],
  ["--accent-fg", "--accent"],
  ["--accent-fg", "--accent-hover"],
  ["--accent-text", "--surface"],
  ["--accent-text", "--accent-soft"],
  ["--danger-text", "--surface"],
  ["--danger-text", "--danger-soft"],
  ["--warn-text", "--surface"],
  ["--warn-text", "--warn-soft"],
  ["--success-text", "--surface"],
  ["--toast-fg", "--toast-bg"],
  ["--menu-fg", "--menu-bg"],
  ["--menu-hover-fg", "--menu-hover-bg"],
];
// Syntax highlighting colours: on the editor surface and on the code-block panel (--surface-3).
for (const t of ["keyword", "string", "number", "comment", "func", "type"])
  TEXT.push([`--syn-${t}`, "--surface"], [`--syn-${t}`, "--surface-3"]);
// Cubical glass layers are translucent: text on them is checked composited over the worst thing that can sit
// underneath, white and the darkest surface token of the theme (see tokens-cubical.css, cubical-glass.css).
const GLASS_TEXT = [
  ["--text", "--glass-bg"],
  ["--text-muted", "--glass-bg"],
  ["--menu-fg", "--glass-bg"],
  ["--text", "--glass-popover-bg"],
  ["--text-muted", "--glass-popover-bg"],
  ["--text-subtle", "--glass-popover-bg"],
  ["--text", "--glass-dialog-bg"],
  ["--text-muted", "--glass-dialog-bg"],
  ["--text-subtle", "--glass-dialog-bg"],
  ["--toast-fg", "--glass-toast-bg"],
];
// Cubical control depth (tokens-cubical.css): filled fields and buttons, checked in every non-high-contrast cubical
// mode (high contrast leaves these tokens undefined and the controls fall back to the flat surface colours).
// Translucent dark fills are composited over --surface by the resolver below.
const DEPTH_TEXT = [
  ["--text", "--field-bg"],
  ["--text-subtle", "--field-bg"],
  ["--text", "--field-bg-hover"],
  ["--text", "--field-bg-focus"],
  ["--field-placeholder", "--field-bg"],
  ["--field-placeholder", "--field-bg-hover"],
  ["--field-placeholder", "--field-bg-focus"],
  ["--text", "--btn-bg"],
  ["--text", "--btn-bg-hover"],
  ["--text", "--btn-bg-active"],
];
const DEPTH_UI = [
  ["--focus", "--field-bg-focus"],
  ["--field-border", "--field-bg"],
  ["--field-border", "--field-bg-chrome"],
  ["--field-border", "--surface"],
  ["--field-border", "--surface-2"],
];
// Evaluated inside a .tb element (dark toolbar: --accent-text and --focus are re-pointed there).
const TB_TEXT = [["--accent-text", "--toolbar-bg"]];
const TB_UI = [["--focus", "--toolbar-bg"]];
const UI = [
  ["--focus", "--surface"],
  ["--focus", "--surface-2"],
  ["--border-control", "--surface"],
  ["--border-control", "--surface-2"],
  ["--border-control", "--surface-raised"],
];
// High contrast only (other modes use the accent as a fill under text, not as a boundary): the accent on the surfaces.
const HC_UI = [
  ["--accent", "--surface"],
  ["--accent", "--surface-3"],
  ["--accent", "--surface-raised"],
];
// Note colour presets (tokens-note.css): ids come from NOTE_COLORS in packages/core, so the check cannot drift.
// Every id gets a text/background pair and a border/surface pair in every theme. A missing token is a failure.
const coreConstants = readFileSync(
  join(root, "packages", "core", "src", "format", "constants.ts"),
  "utf8",
);
const NOTE_COLORS = [
  ...(coreConstants.match(/NOTE_COLORS = \[([\s\S]*?)\]/)?.[1] ?? "").matchAll(/"([a-z]+)"/g),
].map((m) => m[1]);
if (NOTE_COLORS.length !== 9)
  throw new Error(`expected 9 note colours in core, found ${NOTE_COLORS.length}`);
const NOTE_SHAPES = [
  ...(coreConstants.match(/NOTE_SHAPES = \[([\s\S]*?)\]/)?.[1] ?? "").matchAll(/"([a-z]+)"/g),
].map((m) => m[1]);
const noteCss = readFileSync(join(root, "apps", "web", "src", "styles", "tokens-note.css"), "utf8");
for (const s of NOTE_SHAPES) {
  if (!noteCss.includes(`--note-shape-${s}-radius:`))
    throw new Error(`shape token --note-shape-${s}-radius missing`);
}
TEXT.push(...NOTE_COLORS.map((c) => [`--note-color-${c}-text`, `--note-color-${c}-bg`]));
UI.push(...NOTE_COLORS.map((c) => [`--note-color-${c}-border`, "--surface"]));

// Author colours (tokens-author.css): every slot is checked as a caret/outline colour on every surface (UI, 3:1),
// as the text colour of the name flag on a fill of it (4.5:1) and as the selection tint under normal text (4.5:1).
// The slot count must equal AUTHOR_COUNT in apps/web/src/editor/collab/authors.ts.
const authorCss = readFileSync(
  join(root, "apps", "web", "src", "styles", "tokens-author.css"),
  "utf8",
);
const authorTs = readFileSync(
  join(root, "apps", "web", "src", "editor", "collab", "authors.ts"),
  "utf8",
);
const AUTHOR_COUNT = Number(/AUTHOR_COUNT = (\d+)/.exec(authorTs)?.[1]);
const AUTHOR_SLOTS = new Set([...authorCss.matchAll(/^ {2}--author-(\d+):/gm)].map((m) => m[1]));
if (!(AUTHOR_COUNT >= 1) || AUTHOR_SLOTS.size !== AUTHOR_COUNT)
  throw new Error(
    `author slots in tokens-author.css (${AUTHOR_SLOTS.size}) must equal AUTHOR_COUNT (${AUTHOR_COUNT})`,
  );
for (let n = 1; n <= AUTHOR_COUNT; n++) {
  TEXT.push([`--author-${n}-fg`, `--author-${n}`], ["--text", `--author-${n}-soft`]);
  for (const surface of ["--surface", "--surface-2", "--surface-3", "--bg"])
    UI.push([`--author-${n}`, surface]);
}

const ACCENTS = ["blue", "green", "purple", "orange", "rose", "gray", "mono"];
const STYLES = ["classic", "cubical"]; // <html data-style>; every style is checked in every mode
const MODES = [
  { name: "light", scheme: "light", s: { theme: "light" } },
  { name: "dark", scheme: "dark", s: { theme: "dark" } },
  { name: "system-dark", scheme: "dark", s: { theme: "system" } }, // the prefers-color-scheme copy of the dark block
  { name: "hc-light", scheme: "light", s: { theme: "light", highContrast: true } },
  { name: "hc-dark", scheme: "dark", s: { theme: "dark", highContrast: true } },
];

// Start the production build's preview server on our own port; wait until it answers.
const viteBin = join(
  dirname(createRequire(join(root, "package.json")).resolve("vite/package.json")),
  "bin",
  "vite.js",
);
const server = spawn(
  process.execPath,
  [viteBin, "preview", "--port", String(PORT), "--strictPort"],
  {
    cwd: join(root, "apps", "web"),
    stdio: "ignore",
  },
);
const stopServer = () => server.kill();
process.on("exit", stopServer);

async function waitForServer() {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(BASE)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`preview server did not start on ${BASE}`);
}

await waitForServer();
const browser = await chromium.launch();
let fails = 0;
let checked = 0;
try {
  for (const st of STYLES)
    for (const m of MODES) {
      const accents = m.name.startsWith("hc") ? ["blue"] : ACCENTS; // high contrast ignores the accent preset
      for (const a of accents) {
        const ctx = await browser.newContext({ colorScheme: m.scheme });
        await ctx.addInitScript(
          ([k, s]) => localStorage.setItem(k, JSON.stringify(s)),
          [SETTINGS_KEY, { ...m.s, accent: a, uiStyle: st }],
        );
        const depth = st === "cubical" && !m.name.startsWith("hc");
        const page = await ctx.newPage();
        await page.goto(BASE);
        await page.waitForFunction(() => document.documentElement.dataset.theme !== undefined);
        const res = await page.evaluate(
          ([TEXT, UI, TB_TEXT, TB_UI, GLASS]) => {
            const probe = document.createElement("i");
            document.body.append(probe);
            const cvs = document.createElement("canvas");
            cvs.width = cvs.height = 1;
            const g = cvs.getContext("2d", { willReadFrequently: true });
            // Resolve var(--x) to RGB through the canvas, so color-mix() and alpha tokens work; composite over `under`.
            const rgba = (v, under) => {
              probe.style.color = `var(${v})`;
              const css = getComputedStyle(probe).color;
              g.clearRect(0, 0, 1, 1);
              if (under) {
                g.fillStyle = `rgb(${under.join(",")})`;
                g.fillRect(0, 0, 1, 1);
              }
              g.fillStyle = css;
              g.fillRect(0, 0, 1, 1);
              return [...g.getImageData(0, 0, 1, 1).data].slice(0, 3);
            };
            const lum = (c) => {
              const [r, gg, b] = c.map((x) => {
                x /= 255;
                return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
              });
              return 0.2126 * r + 0.7152 * gg + 0.0722 * b;
            };
            const ratio = (f, b) => {
              const [l1, l2] = [lum(f), lum(b)].sort((x, y) => y - x);
              return (l1 + 0.05) / (l2 + 0.05);
            };
            const surf = rgba("--surface", [255, 255, 255]);
            const rootCs = getComputedStyle(document.documentElement);
            const defined = (v) => rootCs.getPropertyValue(v).trim() !== "";
            // An undefined token yields NaN, which fails the threshold test below (never silently skipped).
            const run = (pairs) =>
              pairs.map(([f, b]) => {
                if (!defined(f) || !defined(b)) return [f, b, NaN];
                const bg = rgba(b, surf);
                return [f, b, ratio(rgba(f, bg), bg)];
              });
            const out = { text: run(TEXT), ui: run(UI) };
            const darkest = ["--surface", "--surface-2", "--bg", "--surface-3"]
              .map((v) => rgba(v, [255, 255, 255]))
              .sort((a, b) => lum(a) - lum(b))[0];
            for (const [f, b] of GLASS) {
              if (!defined(f) || !defined(b)) {
                out.text.push([f + " (glass)", b, NaN]);
                continue;
              }
              for (const [name, under] of [
                ["white", [255, 255, 255]],
                ["grey", [128, 128, 128]], // page content dimmed by the 50% modal backdrop
                ["darkest", darkest],
              ]) {
                const bg = rgba(b, under);
                out.text.push([`${f} (glass over ${name})`, b, ratio(rgba(f, bg), bg)]);
              }
            }
            const tb = document.createElement("div");
            tb.className = "tb";
            tb.style.cssText = "position:absolute;visibility:hidden";
            document.body.append(tb);
            tb.append(probe);
            out.text.push(...run(TB_TEXT).map((r) => [`${r[0]} (in .tb)`, r[1], r[2]]));
            out.ui.push(...run(TB_UI).map((r) => [`${r[0]} (in .tb)`, r[1], r[2]]));
            return out;
          },
          [
            depth ? [...TEXT, ...DEPTH_TEXT] : TEXT,
            [...UI, ...(depth ? DEPTH_UI : []), ...(m.name.startsWith("hc") ? HC_UI : [])],
            TB_TEXT,
            TB_UI,
            st === "cubical" ? GLASS_TEXT : [],
          ],
        );
        const bad = [
          ...res.text.filter((r) => !(r[2] >= 4.5)),
          ...res.ui.filter((r) => !(r[2] >= 3)),
        ];
        const pairs = res.text.length + res.ui.length;
        checked += pairs;
        fails += bad.length;
        const fmt = (r) =>
          `${r[0]} on ${r[1]}: ${Number.isNaN(r[2]) ? "token missing" : r[2].toFixed(2)}`;
        console.log(
          `${st}/${m.name}/${a}: ${bad.length ? "FAIL " + bad.map(fmt).join("; ") : `ok (${pairs} pairs)`}`,
        );
        await ctx.close();
      }
    }
} finally {
  await browser.close();
  stopServer();
}
console.log(fails ? `${fails} failing pairs` : `all ${checked} pairs pass (text >= 4.5, UI >= 3)`);
process.exitCode = fails ? 1 : 0;
