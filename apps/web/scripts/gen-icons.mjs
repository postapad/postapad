// Generates the placeholder app icons from one logo geometry using the Chromium that ships with
// @playwright/test. Run manually (`node apps/web/scripts/gen-icons.mjs`) after changing the logo; the PNGs and
// icon.svg in public/icons are committed, so builds never need a browser.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "icons");
mkdirSync(out, { recursive: true });

const BG = "#2e333a"; // --gray-800
const SHEET = "#f7f8fa"; // --gray-50
const ACCENT = "#2563eb"; // --accent-solid (default blue)

// Logo mark on a 512 grid: a note sheet with a folded corner and two text lines.
const mark = `
  <path d="M160 112h138l84 84v204a16 16 0 0 1-16 16H160a16 16 0 0 1-16-16V128a16 16 0 0 1 16-16z" fill="${SHEET}"/>
  <path d="M298 112l84 84h-68a16 16 0 0 1-16-16z" fill="${ACCENT}"/>
  <rect x="184" y="248" width="160" height="16" rx="8" fill="${ACCENT}"/>
  <rect x="184" y="296" width="120" height="16" rx="8" fill="${BG}" opacity="0.55"/>
  <rect x="184" y="344" width="140" height="16" rx="8" fill="${BG}" opacity="0.55"/>`;

/** "any" icon: rounded tile. maskable: full-bleed tile with the mark inside the central safe zone (80%). */
function svg(maskable) {
  const bg = maskable
    ? `<rect width="512" height="512" fill="${BG}"/>`
    : `<rect width="512" height="512" rx="96" fill="${BG}"/>`;
  const body = maskable ? `<g transform="translate(51.2 51.2) scale(0.8)">${mark}</g>` : mark;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">${bg}${body}</svg>`;
}

writeFileSync(join(out, "icon.svg"), svg(false) + "\n");

const targets = [
  ["icon-192.png", 192, false],
  ["icon-512.png", 512, false],
  ["icon-maskable-512.png", 512, true],
  ["apple-touch-icon.png", 180, true],
];
const browser = await chromium.launch();
try {
  for (const [name, size, maskable] of targets) {
    const page = await browser.newPage({ viewport: { width: size, height: size } });
    await page.setContent(
      `<style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${svg(maskable)}`,
    );
    writeFileSync(join(out, name), await page.screenshot({ omitBackground: true }));
    await page.close();
  }
} finally {
  await browser.close();
}
console.log("icons written to", out);
