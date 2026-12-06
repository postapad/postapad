// Generates the app icons from one logo geometry using the Chromium that ships with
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

const FOLD = "#b9c1cc"; // --gray-300-ish, the curled corner's underside

// Logo mark on a 512 grid: a pad of notes. A tilted accent note sits behind a sheet with a curled
// bottom-right corner, and the sheet carries a rounded "P". Shifted so the whole pad is optically centred.
const mark = `<g transform="translate(-14 10)">
  <rect x="150" y="98" width="256" height="256" rx="28" fill="${ACCENT}" transform="rotate(9 278 226)"/>
  <path d="M154 150H358a26 26 0 0 1 26 26V330L308 406H154a26 26 0 0 1-26-26V176a26 26 0 0 1 26-26Z" fill="${SHEET}"/>
  <path d="M384 330L308 406V352a22 22 0 0 1 22-22Z" fill="${FOLD}"/>
  <path d="M216 362V218H268a38 38 0 0 1 0 76H216" fill="none" stroke="${BG}" stroke-width="36" stroke-linecap="round" stroke-linejoin="round"/>
</g>`;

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
