// Generates the app icons from the one logo geometry in src/brand/logo-geometry.ts using the Chromium that ships with
// @playwright/test. Run manually (`node apps/web/scripts/gen-icons.mjs`) after changing the logo; the PNGs and
// icon.svg in public/icons are committed, so builds never need a browser.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "icons");
mkdirSync(out, { recursive: true });

const { LOGO_COLORS, LOGO_SHAPES, logoMarkSvg } = await import("../src/brand/logo-geometry.ts");
const BG = LOGO_COLORS.tile;
const mark = logoMarkSvg();

/** "any" icon: rounded tile. maskable: full-bleed tile with the mark inside the central safe zone (80%). */
function svg(maskable) {
  const bg = maskable
    ? `<rect width="512" height="512" fill="${BG}"/>`
    : `<rect width="512" height="512" rx="${LOGO_SHAPES.tileRadius}" fill="${BG}"/>`;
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

/** Windows icon: PNG-in-ICO (Vista+), one image per size. */
function ico(images) {
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach(([size, png], i) => {
    const at = 6 + 16 * i;
    head[at] = size === 256 ? 0 : size;
    head[at + 1] = size === 256 ? 0 : size;
    head.writeUInt16LE(1, at + 4); // planes
    head.writeUInt16LE(32, at + 6); // bits per pixel
    head.writeUInt32LE(png.length, at + 8);
    head.writeUInt32LE(offset, at + 12);
    offset += png.length;
  });
  return Buffer.concat([head, ...images.map(([, png]) => png)]);
}

const browser = await chromium.launch();
try {
  const render = async (size, maskable) => {
    const page = await browser.newPage({ viewport: { width: size, height: size } });
    await page.setContent(
      `<style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${svg(maskable)}`,
    );
    const png = await page.screenshot({ omitBackground: true });
    await page.close();
    return png;
  };
  for (const [name, size, maskable] of targets)
    writeFileSync(join(out, name), await render(size, maskable));
  // The installer/exe icon lives with the desktop shell (not in the web build, so the PWA never ships it).
  const icoDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "electron", "build");
  mkdirSync(icoDir, { recursive: true });
  const sizes = [16, 24, 32, 48, 64, 256];
  writeFileSync(
    join(icoDir, "icon.ico"),
    ico(await Promise.all(sizes.map(async (n) => [n, await render(n, false)]))),
  );
} finally {
  await browser.close();
}
console.log("icons written to", out);
