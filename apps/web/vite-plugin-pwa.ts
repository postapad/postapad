import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
// Direct file import: the Vite config runs in plain Node, which cannot load the core index (extensionless imports).
import { MIN_SHELL, SHELL_API } from "../../packages/core/src/platform/desktop-api.ts";
import type { Plugin } from "vite";
import { shellCspDigestInput } from "./csp.ts";
// @ts-expect-error plain .mjs script without type declarations (runs in Node only)
import { runtimePackageList } from "../../scripts/lib/package-inventory.mjs";

const here = dirname(fileURLToPath(import.meta.url));

/** "/" or "/sub/" from BASE_PATH (always leading and trailing slash). */
export function normalizeBase(raw: string | undefined): string {
  let b = (raw ?? "/").trim() || "/";
  if (!b.startsWith("/")) b = "/" + b;
  if (!b.endsWith("/")) b += "/";
  return b;
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) out.push(...listFiles(p));
    else out.push(p);
  }
  return out.sort();
}

const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

/**
 * Reads a colour from the design tokens so the manifest never drifts from the UI. Follows `var(--other)` aliases
 * (the first declaration in tokens.css, which is the light theme): --app-bar-bg -> --surface-2 -> --gray-50.
 */
function token(css: string, name: string): string {
  // First declaration of the token (the :root light block comes first; later overrides are for other themes).
  const m = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{3,8}|var\\((--[\\w-]+)\\))`).exec(css);
  if (!m) throw new Error(`token ${name} not found in tokens.css`);
  return m[2] ? token(css, m[2]) : (m[1] ?? "");
}

export function buildManifest(base: string, tokensCss: string) {
  return {
    id: base,
    name: "Postapad",
    short_name: "Postapad",
    description: "Local-first notes that stay on your device.",
    start_url: base,
    scope: base,
    display: "standalone",
    // Installed desktop app: the menubar doubles as the title bar. Falls back to `display` where unsupported.
    display_override: ["window-controls-overlay"],
    // The app bar (menubar) colour in light theme, the same value as the index.html theme-color meta.
    theme_color: token(tokensCss, "--app-bar-bg"),
    background_color: token(tokensCss, "--app-bar-bg"),
    launch_handler: { client_mode: "focus-existing" },
    icons: [
      { src: `${base}icons/icon-192.png`, sizes: "192x192", type: "image/png", purpose: "any" },
      { src: `${base}icons/icon-512.png`, sizes: "512x512", type: "image/png", purpose: "any" },
      {
        src: `${base}icons/icon-maskable-512.png`,
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
}

/**
 * The commit this build was made from: GITHUB_SHA in CI, else `git rev-parse HEAD`, else "unknown".
 * Used only in index.html meta, never in bundled JS (hash-stable chunks).
 */
export function buildCommit(env: NodeJS.ProcessEnv, cwd: string): string {
  const fromEnv = env["GITHUB_SHA"]?.trim();
  if (fromEnv && /^[0-9a-f]{7,64}$/i.test(fromEnv)) return fromEnv.toLowerCase();
  try {
    const out = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return /^[0-9a-f]{40,64}$/.test(out) ? out : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Commit time (ISO 8601) of the built commit; "" when git is not available. Shown in the update dialog. The commit
 * time, not the wall-clock time, is used on purpose: the same commit always builds the same bytes. `commit` is the
 * value of buildCommit, so commit and time always describe the same commit.
 */
export function buildTime(cwd: string, commit = "HEAD"): string {
  const rev = /^[0-9a-f]{7,64}$/i.test(commit) ? commit : "HEAD";
  try {
    const out = execFileSync("git", ["show", "-s", "--format=%cI", rev], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return /^\d{4}-\d{2}-\d{2}T/.test(out) ? out : "";
  } catch {
    return "";
  }
}

/**
 * Build-time PWA assets: manifest.webmanifest, the <link> tags, and /sw.js with the precache list and a cache name
 * derived from the content hash of everything it precaches ("postapad-<hash>"). Production builds only. The demo build
 * (`demo`) emits none of it: no manifest, no service worker, no release files; only the build meta and the icons.
 */
export function pwaPlugin(base: string, demo = false): Plugin {
  const publicDir = join(here, "public");
  const version = (
    JSON.parse(readFileSync(join(here, "package.json"), "utf8")) as { version: string }
  ).version;
  const notes = readFileSync(join(here, "release-notes.json"), "utf8");
  const tokensCss = readFileSync(join(here, "src/styles/tokens.css"), "utf8");
  const commit = buildCommit(process.env, here);
  const built = buildTime(here, commit);
  // The npm packages this release ships, for the update dialog's package changes. Only release.json carries the list:
  // bundled JS must not (hash-stable chunks), and the running page reads its own list from the service worker.
  const packages = runtimePackageList(
    JSON.parse(readFileSync(join(here, "../../package-lock.json"), "utf8")),
  ) as string[];
  return {
    name: "postapad-pwa",
    apply: "build",
    transformIndexHtml() {
      return [
        // The release version lives here and in release.json only, never in bundled JS (hash-stable chunks).
        { tag: "meta", attrs: { name: "postapad-version", content: version }, injectTo: "head" },
        { tag: "meta", attrs: { name: "postapad-commit", content: commit }, injectTo: "head" },
        { tag: "meta", attrs: { name: "postapad-built", content: built }, injectTo: "head" },
        ...(demo
          ? []
          : [
              {
                tag: "link",
                attrs: { rel: "manifest", href: `${base}manifest.webmanifest` },
                injectTo: "head" as const,
              },
            ]),
        {
          tag: "link",
          attrs: { rel: "icon", type: "image/svg+xml", href: `${base}icons/icon.svg` },
          injectTo: "head",
        },
        {
          tag: "link",
          attrs: { rel: "apple-touch-icon", href: `${base}icons/apple-touch-icon.png` },
          injectTo: "head",
        },
      ];
    },
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        if (demo) return;
        const entries = new Map<string, string>(); // url -> content hash (service worker precache + cache name)
        const files: Record<string, { sha256: string; size: number }> = {}; // release.json `files`, final bytes
        const bytes = (body: string | Uint8Array) =>
          typeof body === "string" ? Buffer.from(body, "utf8") : body;
        const addFile = (name: string, body: string | Uint8Array) => {
          const b = bytes(body);
          files[name] = { sha256: sha(b), size: b.byteLength };
        };
        const manifest = JSON.stringify(buildManifest(base, tokensCss), null, 2) + "\n";
        this.emitFile({ type: "asset", fileName: "manifest.webmanifest", source: manifest });
        entries.set(`${base}manifest.webmanifest`, sha(manifest));
        addFile("manifest.webmanifest", manifest);
        let size = 0; // bytes of every precached file except release.json itself
        for (const [fileName, chunk] of Object.entries(bundle)) {
          const body = chunk.type === "chunk" ? chunk.code : chunk.source;
          const url = fileName === "index.html" ? base : base + fileName;
          entries.set(url, sha(body));
          addFile(fileName, body);
          size += bytes(body).byteLength;
        }
        for (const file of listFiles(publicDir)) {
          const rel = relative(publicDir, file).split("\\").join("/");
          const body = readFileSync(file);
          addFile(rel, body); // hosting files too: `files` is the whole dist set
          if (rel === "CNAME") continue; // hosting file, not part of the app (not precached)
          entries.set(base + rel, sha(body));
          size += body.byteLength;
        }
        size += bytes(manifest).byteLength;
        // The release's own fields. They stand in for release.json in the cache name: the real file lists sw.js in
        // `files` and sw.js carries the cache name, so hashing release.json itself would be circular.
        const meta = { version, commit, built, notes: JSON.parse(notes) as unknown };
        entries.set(`${base}release.json`, sha(JSON.stringify(meta)));
        const urls = [...entries.keys()].sort();
        const cacheName =
          "postapad-" + sha(urls.map((u) => `${u}:${entries.get(u)}`).join("\n")).slice(0, 16);
        const template = readFileSync(join(here, "sw/sw.js"), "utf8");
        const source = template
          .replace('"__CACHE_NAME__"', JSON.stringify(cacheName))
          .replace('"__PRECACHE__"', JSON.stringify(urls));
        this.emitFile({ type: "asset", fileName: "sw.js", source });
        addFile("sw.js", source);
        // Shipped with the release so the update dialog can read it from the new worker's own cache. Schema 2 adds
        // the verifiable file list; older readers use version/commit/built/size/notes and ignore the rest.
        const release =
          JSON.stringify({
            schema: 2,
            app: "postapad",
            version,
            commit,
            built,
            size,
            minShell: MIN_SHELL,
            shellApi: SHELL_API,
            cspSha256: sha(shellCspDigestInput()),
            files: Object.fromEntries(
              Object.keys(files)
                .sort()
                .map((k) => [k, files[k]]),
            ),
            packages,
            notes: meta.notes,
          }) + "\n";
        this.emitFile({ type: "asset", fileName: "release.json", source: release });
      },
    },
  };
}
