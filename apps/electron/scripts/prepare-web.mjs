// Copies the built web app (apps/web/dist) into dist/web and writes files.json, the list of every path the
// app:// handler may serve. Not copied: sw.js (no service worker in the desktop app), CNAME, source maps.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, "..", "..", "web", "dist");
const target = join(here, "..", "dist", "web");
const SKIP = new Set(["sw.js", "CNAME"]);
const KNOWN = new Set([
  "html",
  "js",
  "mjs",
  "css",
  "json",
  "webmanifest",
  "wasm",
  "png",
  "jpg",
  "gif",
  "webp",
  "svg",
  "ico",
  "woff2",
  "woff",
  "ttf",
  "otf",
  "txt",
  "postapad-plugin",
]);

if (!existsSync(join(source, "index.html"))) {
  console.error("apps/web/dist is missing: run `npm run build -w @postapad/web` first.");
  process.exit(1);
}
rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });

const files = [];
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      walk(full);
      continue;
    }
    const rel = relative(source, full).split(sep).join("/");
    if (SKIP.has(rel) || rel.endsWith(".map")) continue;
    const ext = rel.slice(rel.lastIndexOf(".") + 1).toLowerCase();
    if (!KNOWN.has(ext)) {
      console.error(`Unknown extension in the web build: ${rel}`);
      process.exit(1);
    }
    mkdirSync(dirname(join(target, rel)), { recursive: true });
    cpSync(full, join(target, rel));
    files.push({
      path: rel,
      sha256: createHash("sha256").update(readFileSync(full)).digest("hex"),
    });
  }
}
walk(source);

// Licence notices of the Rust crates in the sidecar binary. The installer ships the file as a resource
// (resources/licenses/rust-licenses.txt) and the web app shows it in Help > Open-source licences.
const notices = join(here, "..", "dist", "notices", "rust-licenses.txt");
const gen = spawnSync(
  process.execPath,
  [join(here, "..", "..", "..", "scripts", "rust-notices.mjs"), "--out", notices],
  { stdio: "inherit" },
);
if (gen.status !== 0) {
  console.error("could not generate the Rust licence notices (is cargo on PATH?)");
  process.exit(1);
}
cpSync(notices, join(target, "rust-licenses.txt"));
files.push({
  path: "rust-licenses.txt",
  sha256: createHash("sha256").update(readFileSync(notices)).digest("hex"),
});
files.sort((a, b) => a.path.localeCompare(b.path));
writeFileSync(join(target, "files.json"), JSON.stringify(files));
console.log(`web: ${files.length} files`);
