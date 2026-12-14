import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM script without type declarations
import {
  affectedComponents,
  changedFiles,
  computeJobs,
  deployedSha,
  globToRegExp,
  isCovered,
  loadGraph,
  undeployedFiles,
  withUndeployedWeb,
} from "./ci/changes.mjs";

// Lint of the CI workflows (no YAML dependency: the files follow a fixed two-space layout).
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WF_DIR = join(ROOT, ".github", "workflows");
const files = readdirSync(WF_DIR).filter((f) => f.endsWith(".yml"));
const read = (f: string) => readFileSync(join(WF_DIR, f), "utf8").replace(/\r\n/g, "\n");
const all = Object.fromEntries(files.map((f) => [f, read(f)]));

/** Top-level job blocks: name -> text of the block. */
function jobs(text: string): Record<string, string> {
  const start = text.indexOf("\njobs:\n");
  expect(start).toBeGreaterThan(-1);
  const out: Record<string, string> = {};
  let name = "";
  for (const line of text.slice(start + 6).split("\n")) {
    const m = /^ {2}([\w-]+):\s*$/.exec(line);
    if (m) {
      name = m[1]!;
      out[name] = "";
    } else if (name) out[name] += line + "\n";
  }
  return out;
}

const allJobs = () =>
  files.flatMap((f) => Object.entries(jobs(all[f]!)).map(([n, b]) => ({ f, n, b })));
const needsOf = (block: string): string[] => {
  const m = /^ {4}needs:\s*(.+)$/m.exec(block);
  if (!m) return [];
  return m[1]!
    .replace(/[[\]]/g, "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
};
const steps = (block: string) => block.split(/^ {6}- /m).slice(1);
/** Playwright's image in a job's `container:`, pinned by digest; group 1 is the version. */
const PW_IMAGE =
  /^ {6}image: mcr\.microsoft\.com\/playwright:v(\d+\.\d+\.\d+)-[a-z]+@sha256:[0-9a-f]{64}$/m;
const SHARED =
  /^uses: postapad\/\.github\/actions\/checkout-sha256@[0-9a-f]{40}( #.*)?(\n\s+with:[\s\S]*)?$/;

describe("workflow files", () => {
  it("has the orchestrator and the reusable workflows", () => {
    for (const f of [
      "ci.yml",
      "_static.yml",
      "_web.yml",
      "_rust.yml",
      "_diff.yml",
      "_desktop.yml",
      "_desktop-unix.yml",
      "_desktop-e2e.yml",
      "_sidecar.yml",
      "_deploy-pwa.yml",
    ]) {
      expect(files).toContain(f);
    }
    for (const f of files.filter((x) => x.startsWith("_"))) {
      expect(all[f]).toMatch(/^on:\n {2}workflow_call:/m);
      expect(all[f]).not.toMatch(/^ {2}(push|pull_request|schedule):/m);
    }
  });

  it("cites no private planning ids", () => {
    for (const f of files) expect(all[f], f).not.toMatch(/\b(?:[IDQ]|T\d)-\d+\b|\bCI-R\d+\b/);
  });

  it("never uses secrets: inherit or pull_request_target", () => {
    for (const f of files) {
      expect(all[f], f).not.toMatch(/secrets:\s*inherit/);
      expect(all[f], f).not.toMatch(/pull_request_target/);
    }
  });
});

describe("pins, permissions, timeouts", () => {
  it("pins every remote action by a full commit SHA", () => {
    for (const f of files) {
      for (const m of all[f]!.matchAll(/^\s*(?:- )?uses:\s*(\S+)/gm)) {
        const ref = m[1]!;
        if (ref.startsWith("./")) continue;
        expect(ref, `${f}: ${ref}`).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
      }
    }
  });

  it("uses one and the same pinned shared checkout everywhere", () => {
    const shas = new Set<string>();
    for (const { f, n, b } of allJobs()) {
      if (!/^ {4}steps:/m.test(b)) continue;
      const uses = [...b.matchAll(/uses:\s*(postapad\/\.github\/\S+)/g)].map((m) => m[1]!);
      for (const u of uses) shas.add(u);
      const needsRepo = /run:.*\b(npm|npx|cargo|node|rustup)\b/.test(b);
      if (needsRepo) {
        const first = steps(b)[0]!.trim();
        expect(first, `${f}:${n} must start with the shared checkout`).toMatch(SHARED);
      }
    }
    expect(shas.size).toBe(1);
    for (const f of files) {
      expect(all[f], f).not.toContain("actions/checkout@");
      expect(all[f], f).not.toContain("--object-format");
    }
  });

  it("sets top-level contents: read and a permissions block on every job", () => {
    for (const f of files) {
      expect(all[f], f).toMatch(/^permissions:\n {2}contents: read\n/m);
      for (const [n, b] of Object.entries(jobs(all[f]!))) {
        expect(b, `${f}:${n}`).toMatch(/^ {4}permissions:/m);
      }
    }
  });

  it("grants write permissions only to the deploy and release paths", () => {
    const expected: Record<string, string[]> = {
      "ci.yml:deploy-pwa": ["id-token", "pages"],
      "_deploy-pwa.yml:deploy": ["id-token", "pages"],
      "release-shell.yml:release": ["contents"],
      "release-server.yml:release": ["contents", "packages"],
      "release-relay.yml:release": ["contents"],
      "release-relay.yml:publish-image": ["packages"],
      "release-telegram.yml:release": ["contents", "packages"],
    };
    for (const { f, n, b } of allJobs()) {
      const w = [...b.matchAll(/^ {6}([\w-]+): write$/gm)].map((m) => m[1]);
      if (w.length) {
        expect(Object.keys(expected), `${f}:${n}`).toContain(`${f}:${n}`);
        expect(w.sort()).toEqual(expected[`${f}:${n}`]);
      }
    }
  });

  it("gives every runner job a timeout", () => {
    for (const { f, n, b } of allJobs()) {
      if (/^ {4}uses:/m.test(b)) continue;
      expect(b, `${f}:${n}`).toMatch(/^ {4}timeout-minutes: \d+$/m);
    }
  });
});

describe("step order", () => {
  const order = (b: string, needle: RegExp) => b.search(needle);

  it("runs npm ci before any other npm/npx/node step that needs dependencies", () => {
    for (const { f, n, b } of allJobs()) {
      const ci = order(b, /run: npm ci/);
      if (ci < 0) continue;
      const first = order(b, /run: (npm (run|test)|npx|node scripts)/);
      expect(first === -1 || first > ci, `${f}:${n}`).toBe(true);
    }
  });

  it("installs Playwright browsers before any step that launches one", () => {
    let launching = 0;
    for (const { f, n, b } of allJobs()) {
      const use = order(b, /run: .*(playwright test|test:e2e(?!:electron)|check-contrast)/);
      if (use < 0) continue;
      launching++;
      // A job in Playwright's own image has the browsers already.
      if (PW_IMAGE.test(b)) continue;
      const install = order(b, /playwright install/);
      expect(install, `${f}:${n}`).toBeGreaterThanOrEqual(0);
      expect(install, `${f}:${n}`).toBeLessThan(use);
    }
    expect(launching).toBeGreaterThanOrEqual(2);
  });

  it("runs the web e2e in the Playwright image of the locked version, pinned by digest", () => {
    const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8")) as {
      packages: Record<string, { version?: string }>;
    };
    const locked = lock.packages["node_modules/@playwright/test"]?.version;
    expect(locked).toMatch(/^\d+\.\d+\.\d+$/);
    const e2e = jobs(all["_web.yml"]!).e2e!;
    const m = PW_IMAGE.exec(e2e);
    expect(m, "e2e job container image").not.toBeNull();
    expect(m![1], "image tag = @playwright/test in package-lock.json").toBe(locked);
    for (const { f, n, b } of allJobs()) {
      const img = PW_IMAGE.exec(b);
      if (img) expect(img[1], `${f}:${n}`).toBe(locked);
    }
  });

  it("downloads and verifies web-dist before smoke and contrast", () => {
    const b = jobs(all["_web.yml"]!)["prod-checks"]!;
    const dl = order(b, /download-artifact/);
    const verify = order(b, /dist-digest/);
    const smoke = order(b, /playwright\.smoke\.config/);
    const contrast = order(b, /check-contrast/);
    expect(dl).toBeGreaterThan(-1);
    expect(verify).toBeGreaterThan(dl);
    expect(smoke).toBeGreaterThan(verify);
    expect(contrast).toBeGreaterThan(smoke);
    // The demo build is made and tested right after the smoke run, from its own script (never `npm run build`).
    const demoBuild = order(b, /scripts\/build-demo\.mjs/);
    const demoE2e = order(b, /playwright\.demo\.config/);
    expect(demoBuild).toBeGreaterThan(smoke);
    expect(demoE2e).toBeGreaterThan(demoBuild);
    expect(contrast).toBeGreaterThan(demoE2e);
    expect(b).not.toMatch(/npm run build|vite build|contrast:check/);
  });

  it("builds the web app once per run, plus the desktop job's own build, and the CLI only in rust", () => {
    const builds = allJobs().filter(({ b }) => /run: npm run build\b/.test(b));
    expect(builds.map((x) => `${x.f}:${x.n}`).sort()).toEqual([
      "_desktop-e2e.yml:desktop-e2e",
      "_desktop-unix.yml:desktop",
      "_desktop.yml:desktop",
      "_web.yml:build",
    ]);
    const cli = allJobs().filter(({ b }) => /cargo build -p postapad-cli/.test(b));
    expect(cli.map((x) => `${x.f}:${x.n}`)).toEqual(["_rust.yml:rust"]);
    expect(jobs(all["_diff.yml"]!)["diff"]).toMatch(/download-artifact[\s\S]*--bin bin\/postapad/);
  });

  it("keeps the Electron binary download out of every job but the desktop ones", () => {
    for (const f of files.filter((x) => /npm ci/.test(all[x]!))) {
      if (f === "_desktop.yml" || f === "_desktop-unix.yml" || f === "_desktop-e2e.yml") {
        expect(all[f], f).not.toMatch(/ELECTRON_SKIP_BINARY_DOWNLOAD/);
      } else {
        expect(all[f], f).toMatch(/^env:\n {2}ELECTRON_SKIP_BINARY_DOWNLOAD: "1"$/m);
      }
    }
  });

  it("builds the unsigned installer as an artifact only, after unit tests and the e2e smoke", () => {
    const b = jobs(all["_desktop.yml"]!)["desktop"]!;
    expect(b).toMatch(/runs-on: windows-latest/);
    const unit = order(b, /vitest\.mjs run apps\/electron/);
    const e2e = order(b, /test:e2e:electron/);
    const dist = order(b, /dist:win/);
    const upload = order(b, /upload-artifact/);
    expect(unit).toBeGreaterThan(order(b, /npm ci/));
    expect(e2e).toBeGreaterThan(unit);
    expect(dist).toBeGreaterThan(e2e);
    expect(upload).toBeGreaterThan(dist);
    expect(b).not.toMatch(/gh release|action-gh-release|--publish always|secrets\./);
    expect(all["_desktop.yml"]).not.toMatch(/contents: write|tags:/);
  });

  it("builds the macOS and Linux installers as artifacts only, after unit tests and the e2e", () => {
    const y = all["_desktop-unix.yml"]!;
    const b = jobs(y)["desktop"]!;
    for (const r of ["runner: macos-latest", "runner: macos-15-intel", "runner: ubuntu-22.04"]) {
      expect(b).toContain(r);
    }
    const unit = order(b, /vitest\.mjs run apps\/electron/);
    const e2e = order(b, /test:e2e:electron/);
    const dist = order(b, /dist:\$PLATFORM/);
    const fuses = order(b, /check-fuses\.mjs/);
    const upload = order(b, /name: postapad-\$\{\{ matrix\.name \}\}-installer/);
    expect(unit).toBeGreaterThan(order(b, /npm ci/));
    expect(e2e).toBeGreaterThan(unit);
    expect(dist).toBeGreaterThan(e2e);
    expect(fuses).toBeGreaterThan(dist);
    expect(upload).toBeGreaterThan(fuses);
    expect(b).not.toMatch(/gh release|action-gh-release|--publish always|secrets\./);
    expect(y).not.toMatch(/contents: write|tags:/);
  });

  it("runs the sidecar binary tests in the rust job and keeps them out of the binary-free web unit job", () => {
    const rust = jobs(all["_rust.yml"]!)["rust"]!;
    expect(
      rust.indexOf("POSTAPAD_BIN: ${{ github.workspace }}/target/debug/postapad"),
    ).toBeGreaterThan(order(rust, /cargo build -p postapad-cli/));
    expect(rust).toContain("vitest.mjs run packages/sidecar-client/test");
    const cfg = readFileSync(join(ROOT, "vitest.config.mjs"), "utf8");
    expect(cfg).toContain("process.env.CI && !process.env.POSTAPAD_BIN");
    expect(cfg).toContain("packages/sidecar-client/test/conformance.test.ts");
  });

  it("runs the Electron e2e on Ubuntu under a virtual display, against the release sidecar", () => {
    const b = jobs(all["_desktop-e2e.yml"]!)["desktop-e2e"]!;
    expect(b).toMatch(/runs-on: ubuntu-latest/);
    expect(b).toContain("POSTAPAD_BIN: ${{ github.workspace }}/target/release/postapad");
    const ci = order(b, /run: npm ci/);
    const bin = order(b, /cargo build --release --locked -p postapad-cli/);
    const web = order(b, /npm run build -w @postapad\/web/);
    const e2e = order(b, /xvfb-run -a npm run test:e2e:electron/);
    expect(bin).toBeGreaterThan(ci);
    expect(web).toBeGreaterThan(ci);
    expect(e2e).toBeGreaterThan(bin);
    expect(e2e).toBeGreaterThan(web);
    expect(b).not.toMatch(/dist:|gh release|secrets\./);
  });

  it("runs the sidecar conformance suite against a release build of the sidecar", () => {
    const b = jobs(all["_sidecar.yml"]!)["sidecar"]!;
    const bin = order(b, /cargo build --release --locked -p postapad-cli/);
    const suite = order(b, /vitest\.mjs run packages\/sidecar-client\/test\/conformance\.test\.ts/);
    expect(bin).toBeGreaterThan(order(b, /run: npm ci/));
    expect(suite).toBeGreaterThan(bin);
    expect(b).toContain("POSTAPAD_BIN: ${{ github.workspace }}/target/release/postapad");
    expect(b).not.toMatch(/secrets\./);
  });

  it("points the desktop e2e at the release sidecar binary by absolute path", () => {
    const b = jobs(all["_desktop.yml"]!)["desktop"]!;
    expect(b).toContain("POSTAPAD_BIN: ${{ github.workspace }}/target/release/postapad.exe");
  });

  it("splits the static checks by tier and covers each check exactly once", () => {
    const b = jobs(all["_static.yml"]!)["static"]!;
    expect(all["_static.yml"]).toMatch(/inputs:\n {6}tier:\n[\s\S]*?required: true/);
    const tierOf = (cmd: RegExp) =>
      steps(b)
        .filter((s) => cmd.test(s))
        .map((s) => /if: inputs\.tier == '([\w-]+)'/.exec(s)?.[1]);
    const critical = [
      /eslint \. --ignore-pattern "apps\/electron\/\*\*"/,
      /licenses:check/,
      /check:release-notes/,
      /privacy:check/,
      /corpus:check/,
      /typecheck -w @postapad\/core -w @postapad\/sidecar-client -w @postapad\/git-sync -w @postapad\/sync -w @postapad\/plugin-api -w @postapad\/web$/m,
    ];
    const nonCritical = [
      /format:check/,
      /commits:check/,
      /eslint apps\/electron/,
      /typecheck -w @postapad\/electron$/m,
    ];
    for (const c of critical) expect(tierOf(c), String(c)).toEqual(["pwa-critical"]);
    for (const c of nonCritical) expect(tierOf(c), String(c)).toEqual(["non-critical"]);
    // No unconditional check, and no whole-repo lint or typecheck left over.
    for (const s of steps(b).filter((x) => /run: (npm run|npx)/.test(x))) {
      expect(s).toMatch(/if: inputs\.tier == /);
    }
    expect(b).not.toMatch(/run: npm run (lint|typecheck)$/m);
    expect(b).toMatch(/inputs\.tier != 'pwa-critical' && inputs\.tier != 'non-critical'/);
  });

  it("keeps the desktop shell's unit tests out of the critical web unit job", () => {
    const unit = jobs(all["_web.yml"]!)["unit"]!;
    expect(unit).toContain(`run: npm test -- --exclude "apps/electron/**"`);
    expect(jobs(all["_desktop.yml"]!)["desktop"]).toContain("vitest.mjs run apps/electron");
  });

  it("limits the rust cache to main", () => {
    expect(all["_rust.yml"]).toMatch(/save-if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}/);
  });
});

describe("release-shell", () => {
  const y = all["release-shell.yml"]!;
  const g = jobs(y);

  it("runs on v* tags and manual dry runs only", () => {
    expect(y).toMatch(/^on:\n {2}push:\n {4}tags: \["v\*"\]\n {2}workflow_dispatch:/m);
    expect(y).not.toMatch(/branches:|pull_request|schedule:/);
  });

  it("verifies the tag first, reuses the desktop workflow, then releases", () => {
    expect(needsOf(g["build"]!)).toEqual(["verify"]);
    expect(g["build"]).toMatch(/uses: \.\/\.github\/workflows\/_desktop\.yml/);
    expect(needsOf(g["build-unix"]!)).toEqual(["verify"]);
    expect(g["build-unix"]).toMatch(/uses: \.\/\.github\/workflows\/_desktop-unix\.yml/);
    expect(needsOf(g["release"]!).sort()).toEqual(["build", "build-unix", "verify"]);
    expect(g["verify"]).toMatch(/apps\/electron\/package\.json/);
    expect(g["verify"]).toMatch(/compare\/\$\{GITHUB_SHA\}\.\.\.main/);
  });

  it("refuses a tag build when web-keys.json is empty, but not a dry run", () => {
    const v = g["verify"]!;
    const dry = v.search(/Dry run on/);
    const keys = v.search(/web-keys\.json/);
    expect(keys).toBeGreaterThan(dry);
    expect(v).toMatch(/Array\.isArray\(k\) && k\.length > 0/);
    expect(v).toMatch(/::error::apps\/electron\/web-keys\.json has no public key/);
    expect(v.search(/exit 0/)).toBeLessThan(keys);
  });

  it("writes only in the tag-gated release job, behind the shell-release environment", () => {
    expect(g["verify"]).not.toMatch(/write/);
    expect(g["build"]).not.toMatch(/write/);
    expect(g["build-unix"]).not.toMatch(/write/);
    const r = g["release"]!;
    expect(r).toMatch(/if: github\.event_name == 'push' && github\.ref_type == 'tag'/);
    expect(r).toMatch(/environment: shell-release/);
    expect(r).toMatch(/contents: write/);
  });

  it("creates exactly one draft release, from env values, never from expressions in the script", () => {
    expect(y.match(/gh release create/g)).toHaveLength(1);
    const r = g["release"]!;
    expect(r).toMatch(/gh release create "\$TAG" --draft --verify-tag/);
    expect(r).toMatch(/SHA256SUMS\.txt/);
    for (const a of [
      ".exe",
      "mac-arm64.dmg",
      "mac-x64.dmg",
      "linux-amd64.deb",
      "linux-x86_64.AppImage",
      "linux-x86_64.rpm",
    ]) {
      expect(r).toContain(a);
    }
    expect(r).toMatch(/release-shell-notes\.mjs/);
    for (const s of steps(y).filter((x) => /\brun: /.test(x))) {
      const script = s.slice(s.indexOf("run:"));
      expect(script, "no expression inside run scripts").not.toMatch(/\$\{\{/);
    }
  });
});

describe("release-relay", () => {
  const y = all["release-relay.yml"]!;
  const g = jobs(y);

  it("runs on relay-v* tags, manual dry runs and relay pull requests, never on a schedule", () => {
    expect(y).toMatch(/^ {4}tags: \["relay-v\*"\]/m);
    expect(y).toMatch(/^ {2}workflow_dispatch:/m);
    expect(y).toMatch(/^ {2}pull_request:\n {4}paths:/m);
    expect(y).not.toMatch(/schedule:|branches:/);
  });

  it("never creates a tag", () => {
    // `cargo build --target "$TARGET"` is a compiler flag, not a release target commit.
    expect(y).not.toMatch(/git tag|git push|gh api [^\n]*git\/refs|--target(?! "\$TARGET")/);
    expect(y.match(/gh release create/g)).toHaveLength(1);
  });

  it("builds the wasm only through the pinned container script", () => {
    expect(y).toMatch(/run: bash relay-cf\/build\/build\.sh/);
    expect(y).not.toMatch(/wasm32|wasm-bindgen|wasm-pack/);
  });

  it("installs the repository's exact toolchain, with the wasm target, in the build container", () => {
    // cargo in /src follows rust-toolchain.toml; if the image lacks that exact toolchain, rustup
    // fetches it at build time without the wasm target and the build fails.
    const channel = /^channel = "([^"]+)"$/m.exec(
      readFileSync(join(ROOT, "rust-toolchain.toml"), "utf8"),
    )?.[1];
    const docker = readFileSync(join(ROOT, "relay-cf/build/Dockerfile"), "utf8");
    expect(channel).toMatch(/^\d+\.\d+\.\d+$/);
    expect(docker).toContain(
      `rustup toolchain install ${channel} --profile minimal --target wasm32-unknown-unknown`,
    );
  });

  it("writes only in the tag-gated jobs, behind the relay-release environment", () => {
    for (const n of ["release", "publish-image"]) {
      const b = g[n]!;
      expect(b, n).toMatch(/if: github\.event_name == 'push' && github\.ref_type == 'tag'/);
      expect(b, n).toMatch(/environment: relay-release/);
    }
    expect(g["release"]).toMatch(/contents: write/);
    expect(g["release"]).toMatch(/gh release create "\$TAG" --draft --verify-tag/);
    expect(g["publish-image"]).toMatch(/packages: write/);
    for (const n of ["verify", "binaries", "cf-bundle", "image", "sums"]) {
      expect(g[n], n).not.toMatch(/write|docker push|docker login/);
    }
  });

  it("verifies first, builds everything, and publishes only after the sums exist", () => {
    for (const n of ["binaries", "cf-bundle", "image"]) expect(needsOf(g[n]!)).toEqual(["verify"]);
    expect(needsOf(g["sums"]!).sort()).toEqual(["binaries", "cf-bundle"]);
    expect(needsOf(g["release"]!).sort()).toEqual(["sums", "verify"]);
    expect(needsOf(g["publish-image"]!).sort()).toEqual(["image", "sums", "verify"]);
    expect(g["verify"]).toMatch(/relay-v\$\{version\}/);
    expect(g["verify"]).toMatch(/compare\/\$\{GITHUB_SHA\}\.\.\.main/);
    expect(g["sums"]).toMatch(/sha256sum \* > SHA256SUMS/);
  });

  it("keeps expressions out of run scripts", () => {
    // Per job: a step's text runs to the next step, so a whole-file split pulls the next job's header in.
    for (const b of Object.values(g)) {
      for (const s of steps(b).filter((x) => /\brun: /.test(x))) {
        expect(s.slice(s.indexOf("run:")), "no expression inside run scripts").not.toMatch(
          /\$\{\{/,
        );
      }
    }
  });

  it("pins every base image by digest", () => {
    for (const f of ["docker/relay.Dockerfile", "relay-cf/build/Dockerfile"]) {
      const text = readFileSync(join(ROOT, f), "utf8");
      for (const m of text.matchAll(/^FROM (\S+)/gm)) {
        if (m[1] === "scratch") continue;
        expect(m[1], f).toMatch(/@sha256:[0-9a-f]{64}$/);
      }
    }
  });
});

describe("release-server", () => {
  const y = all["release-server.yml"]!;
  const g = jobs(y);

  it("runs on server-v* tags and manual dry runs only", () => {
    expect(y).toMatch(/^on:\n {2}push:\n {4}tags: \["server-v\*"\]\n {2}workflow_dispatch:/m);
    expect(y).not.toMatch(/branches:|pull_request|schedule:/);
  });

  it("verifies the tag first, builds, then releases", () => {
    expect(needsOf(g["build"]!)).toEqual(["verify"]);
    expect(needsOf(g["release"]!).sort()).toEqual(["build", "verify"]);
    expect(g["verify"]).toMatch(/crates\/postapad-server-core\/Cargo\.toml/);
    expect(g["verify"]).toMatch(/compare\/\$\{GITHUB_SHA\}\.\.\.main/);
    expect(g["verify"]!.search(/Dry run on/)).toBeLessThan(g["verify"]!.search(/does not match/));
  });

  it("pushes and releases only from the tag-gated release job", () => {
    for (const j of ["verify", "build"]) {
      expect(g[j], j).not.toMatch(/write|docker push|docker login|gh release/);
    }
    const r = g["release"]!;
    expect(r).toMatch(/if: github\.event_name == 'push' && github\.ref_type == 'tag'/);
    expect(r).toMatch(/environment: server-release/);
    expect(r).toMatch(/contents: write/);
    expect(r).toMatch(/packages: write/);
    expect(y.match(/docker push/g)).toHaveLength(2);
    expect(y.match(/gh release create/g)).toHaveLength(1);
    expect(r).toMatch(/gh release create "\$TAG" --draft --verify-tag/);
  });

  it("names the image postapad-server, like postapad-relay", () => {
    expect(y).toMatch(/image="ghcr\.io\/\$\{OWNER,,\}\/postapad-server"/);
    expect(y).not.toMatch(/ghcr\.io\/[^"\s]*\/server\b/);
  });

  it("logs in with the workflow token on stdin and uses no expressions in scripts", () => {
    expect(g["release"]).toMatch(/--password-stdin/);
    for (const s of steps(y).filter((x) => /\brun: /.test(x))) {
      const script = s.slice(s.indexOf("run:"));
      expect(script, "no expression inside run scripts").not.toMatch(/\$\{\{/);
    }
  });

  it("builds the image from the repo Dockerfile and smoke-tests init and invite", () => {
    expect(g["build"]).toMatch(/docker build -f docker\/server\.Dockerfile/);
    expect(g["build"]).toMatch(/serve init/);
    expect(g["build"]).toMatch(/serve invite/);
  });
});

describe("server Dockerfile", () => {
  const d = readFileSync(join(ROOT, "docker", "server.Dockerfile"), "utf8").replace(/\r\n/g, "\n");

  it("pins every base image by digest", () => {
    const froms = [...d.matchAll(/^FROM (\S+)/gm)].map((m) => m[1]!);
    expect(froms.length).toBeGreaterThan(0);
    for (const f of froms) expect(f).toMatch(/@sha256:[0-9a-f]{64}$/);
  });

  it("runs as a non-root user with a data volume and the server feature", () => {
    expect(d).toMatch(/^USER 65532:65532$/m);
    expect(d).toMatch(/^VOLUME \["\/data"\]$/m);
    expect(d).toMatch(/--features server/);
    expect(d).toMatch(/--locked/);
  });

  it("hard-codes no public address", () => {
    expect(d).not.toMatch(/https?:\/\/|wss?:\/\//);
  });
});

describe("orchestrator graph", () => {
  const ci = all["ci.yml"]!;
  const j = jobs(ci);

  it("triggers on PR, main push, nightly and manual runs", () => {
    expect(ci).toMatch(/^ {2}push:\n {4}branches: \[main\]/m);
    expect(ci).toMatch(/^ {2}pull_request:/m);
    expect(ci).toMatch(/^ {2}schedule:/m);
    expect(ci).toMatch(/^ {2}workflow_dispatch:/m);
  });

  it("cancels superseded pull request runs and never queues push runs behind each other", () => {
    // Nightly and manual runs share github.ref with main pushes; they must not share the group.
    expect(ci).toMatch(
      /group: ci-\$\{\{ github\.workflow \}\}-\$\{\{ github\.event_name \}\}-\$\{\{ github\.event_name == 'push' && github\.run_id \|\| github\.ref \}\}/,
    );
    expect(ci).toMatch(/cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/);
  });

  it("keeps the deploy in its own never-cancelled group, independent of the workflow group", () => {
    // A push run's group is unique, so it cannot wait for an older run's desktop or rust job.
    // Deploys serialize only through the job-level group, so two deploys never overlap.
    const deploy = read("_deploy-pwa.yml");
    expect(deploy).toMatch(/group: pages\n\s+cancel-in-progress: false/);
    expect(deploy).toMatch(/needs\.guard\.outputs\.current == 'true'/);
    expect(ci).not.toMatch(/group: pages/);
  });

  // The two branches of checks. Only the pwa-critical one gates the web deploy.
  const CRITICAL = ["static-pwa-critical", "web"];
  const NON_CRITICAL = [
    "static-non-critical",
    "rust",
    "diff",
    "desktop",
    "desktop-linux",
    "sidecar",
  ];
  const GATES = ["pwa-critical-ok", "non-critical-ok"];

  /** Every job reachable through needs (direct and indirect). */
  const ancestors = (n: string, seen = new Set<string>()): Set<string> => {
    for (const p of needsOf(j[n]!)) {
      if (!seen.has(p)) {
        seen.add(p);
        ancestors(p, seen);
      }
    }
    return seen;
  };

  it("makes every component job depend on changes and gates it on its output", () => {
    for (const n of [...CRITICAL, ...NON_CRITICAL]) {
      expect(needsOf(j[n]!)).toContain("changes");
    }
    for (const [n, out] of [
      ["web", "web"],
      ["rust", "rust"],
      ["diff", "diff"],
      ["desktop", "desktop"],
      ["desktop-linux", "desktop"],
      ["sidecar", "rust"],
    ] as const) {
      expect(j[n]).toMatch(new RegExp(`if: needs\\.changes\\.outputs\\.${out} == 'true'`));
    }
    expect(needsOf(j["diff"]!)).toContain("rust");
    expect(needsOf(j["changes"]!)).toEqual([]);
  });

  it("puts every component job in exactly one branch", () => {
    const components = Object.keys(j).filter(
      (n) => n !== "changes" && n !== "sign-web" && n !== "deploy-pwa" && !GATES.includes(n),
    );
    expect([...CRITICAL, ...NON_CRITICAL].sort()).toEqual(components.sort());
  });

  it("calls the static checks once per tier", () => {
    expect(j["static-pwa-critical"]).toMatch(/uses: \.\/\.github\/workflows\/_static\.yml/);
    expect(j["static-pwa-critical"]).toMatch(/tier: pwa-critical$/m);
    expect(j["static-non-critical"]).toMatch(/uses: \.\/\.github\/workflows\/_static\.yml/);
    expect(j["static-non-critical"]).toMatch(/tier: non-critical$/m);
  });

  it("aggregates each branch in its own gate, always evaluated, skipped counts as pass", () => {
    expect(needsOf(j["pwa-critical-ok"]!).sort()).toEqual(["changes", ...CRITICAL].sort());
    expect(needsOf(j["non-critical-ok"]!).sort()).toEqual(["changes", ...NON_CRITICAL].sort());
    for (const g of GATES) {
      expect(j[g], g).toMatch(/if: always\(\)/);
      expect(j[g], g).toMatch(/"failure" or \.result == "cancelled"/);
      expect(j[g], g).not.toMatch(/skipped/);
      expect(j[g], g).toMatch(/\.changes\.result.*success/);
    }
  });

  it("keeps the critical branch independent of the non-critical one", () => {
    for (const n of [...CRITICAL, "pwa-critical-ok", "sign-web", "deploy-pwa"]) {
      const up = ancestors(n);
      for (const nc of [...NON_CRITICAL, "non-critical-ok"])
        expect(up.has(nc), `${n} <- ${nc}`).toBe(false);
    }
  });

  it("gates deploy-pwa on pwa-critical-ok, main pushes and an affected web", () => {
    const d = j["deploy-pwa"]!;
    expect(needsOf(d).sort()).toEqual(["changes", "pwa-critical-ok", "sign-web", "web"]);
    expect(d).toMatch(/github\.event_name == 'push'/);
    expect(d).toMatch(/github\.ref == 'refs\/heads\/main'/);
    expect(d).toMatch(/needs\.changes\.outputs\.web == 'true'/);
    expect(d).toMatch(/needs\.pwa-critical-ok\.result == 'success'/);
    expect(d).not.toMatch(/non-critical/);
    expect(d).toMatch(/dist-digest: \$\{\{ needs\.web\.outputs\.dist-digest \}\}/);
    for (const n of Object.keys(j)) {
      if (n !== "deploy-pwa") expect(needsOf(j[n]!), n).not.toContain("deploy-pwa");
    }
  });

  it("signs the tested build on main pushes, after the critical gate, before the deploy", () => {
    const s = j["sign-web"]!;
    expect(needsOf(s).sort()).toEqual(["changes", "pwa-critical-ok", "web"]);
    expect(s).not.toMatch(/^ {4}uses:/m);
    expect(s).toMatch(/github\.event_name == 'push'/);
    expect(s).toMatch(/github\.ref == 'refs\/heads\/main'/);
    expect(s).toMatch(/needs\.pwa-critical-ok\.result == 'success'/);
    expect(s).toMatch(/EXPECTED: \$\{\{ needs\.web\.outputs\.dist-digest \}\}/);
    expect(s).not.toMatch(/^\s+secrets:/m);
  });

  it("keeps the signing key in a minimal job: its own environment, no dependency install", () => {
    const y = all["ci.yml"]!;
    const sign = j["sign-web"]!;
    expect(sign).toMatch(/environment:\n\s+name: web-release/);
    expect(sign).not.toMatch(/npm|npx|cargo/);
    expect(sign).not.toMatch(/\n {6}contents: write|id-token|pages:/);
    // The secret reaches exactly one step, through env, never inside a script.
    expect(y.match(/secrets\.WEB_SIGNING_KEY/g)).toHaveLength(1);
    expect(y.match(/WEB_SIGNING_KEY/g)).toHaveLength(2);
    expect(sign).toMatch(
      /env:\n\s+WEB_SIGNING_KEY: \$\{\{ secrets\.WEB_SIGNING_KEY \}\}\n\s+run: node scripts\/sign-web\.mjs/,
    );
    for (const f of files.filter((x) => x !== "ci.yml")) {
      expect(all[f], f).not.toMatch(/WEB_SIGNING_KEY/);
    }
    const dl = sign.search(/download-artifact/);
    const verify = sign.search(/needs\.web\.outputs\.dist-digest/);
    const run = sign.search(/sign-web\.mjs/);
    expect(verify).toBeGreaterThan(dl);
    expect(run).toBeGreaterThan(verify);
    expect(sign).toMatch(/name: web-sig-\$\{\{ github\.run_attempt \}\}/);
    // Pinned to the Node major the repo is built for, never a moving alias.
    expect(sign).toMatch(/node-version: 24\n/);
    expect(sign).not.toMatch(/lts/);
  });

  it("copies the signature into the deployed site after the digest check", () => {
    const d = jobs(all["_deploy-pwa.yml"]!)["deploy"]!;
    const verify = d.search(/inputs\.dist-digest/);
    const sig = d.search(/pattern: web-sig-\*\n/);
    const copy = d.search(/cp "\$f" site\/release\.json\.sig/);
    const upload = d.search(/upload-pages-artifact/);
    expect(sig).toBeGreaterThan(verify);
    expect(copy).toBeGreaterThan(sig);
    expect(upload).toBeGreaterThan(copy);
  });

  it("never deploys unsigned when sign-web signed, even in a later attempt", () => {
    const ci = all["ci.yml"]!;
    const sign = j["sign-web"]!;
    const d = jobs(all["_deploy-pwa.yml"]!)["deploy"]!;
    expect(sign).toMatch(/outputs:\n\s+signed: \$\{\{ steps\.signed\.outputs\.signed \}\}/);
    expect(sign).toMatch(/\[ -f web-sig\/release\.json\.sig \]/);
    expect(ci).toMatch(/signed: \$\{\{ needs\.sign-web\.outputs\.signed \}\}/);
    // The signature is found from any attempt, not only the current one.
    expect(d).not.toMatch(/pattern: web-sig-\$\{\{/);
    expect(d).toMatch(/SIGNED: \$\{\{ inputs\.signed \}\}/);
    // Signed but no file: fail. Unsigned is allowed only for an explicit "false".
    expect(d).toMatch(/elif \[ "\$SIGNED" = "true" \]; then\n\s+echo "::error::[^\n]*\n\s+exit 1/);
    expect(d).toMatch(/elif \[ "\$SIGNED" = "false" \]; then\n\s+echo "::notice::/);
    expect(d).toMatch(/else\n\s+echo "::error::[^\n]*\n\s+exit 1/);
    expect(d).toMatch(/name: github-pages-\$\{\{ github\.run_attempt \}\}/);
  });

  it("deploys exactly the tested web-dist, only if still the head of main", () => {
    const y = all["_deploy-pwa.yml"]!;
    const g = jobs(y);
    expect(needsOf(g["deploy"]!)).toEqual(["guard"]);
    expect(g["deploy"]).toMatch(/if: needs\.guard\.outputs\.current == 'true'/);
    expect(g["guard"]).toMatch(/commits\/main/);
    expect(g["guard"]).toMatch(/\$GITHUB_SHA/);
    expect(g["deploy"]).toMatch(/group: pages\n\s+cancel-in-progress: false/);
    expect(g["deploy"]).toMatch(/environment:\n\s+name: github-pages/);
    const d = g["deploy"]!;
    const dl = d.search(/download-artifact/);
    const verify = d.search(/inputs\.dist-digest/);
    const upload = d.search(/upload-pages-artifact/);
    const deploy = d.search(/deploy-pages/);
    expect(dl).toBeGreaterThan(-1);
    expect(verify).toBeGreaterThan(dl);
    expect(upload).toBeGreaterThan(verify);
    expect(deploy).toBeGreaterThan(upload);
    expect(d).toMatch(/name: web-dist/);
    expect(d).not.toMatch(/npm|cargo|checkout/);
    // The head is checked again after the job left the pages queue; a superseded run skips the publish.
    const recheck = d.search(/id: head\b/);
    expect(recheck).toBeGreaterThan(verify);
    expect(recheck).toBeLessThan(upload);
    expect(d).toMatch(/commits\/main/);
    expect(d).toMatch(/\$GITHUB_SHA/);
    for (const action of ["configure-pages", "upload-pages-artifact", "deploy-pages"]) {
      const step = steps(d).find((x) => x.includes(action))!;
      expect(step, action).toMatch(/if: steps\.head\.outputs\.current == 'true'/);
    }
    // Only the deploy workflow touches Pages.
    for (const f of files.filter((x) => x !== "_deploy-pwa.yml")) {
      expect(all[f], f).not.toMatch(/deploy-pages|upload-pages-artifact/);
    }
  });
});

describe("change graph", () => {
  const graph = loadGraph();
  const run = (...f: string[]) => computeJobs(f, graph);
  const tracked = execFileSync("git", ["-c", "core.quotepath=off", "ls-files", "-z"], {
    cwd: ROOT,
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);

  it("maps every tracked file to a component or a run-everything path", () => {
    const orphans = tracked.filter((f) => !isCovered(f, graph));
    expect(orphans).toEqual([]);
  });

  it("references only known components", () => {
    const names = Object.keys(graph.components);
    for (const c of Object.values<{ dependsOn: string[] }>(graph.components)) {
      for (const d of c.dependsOn) expect(names).toContain(d);
    }
    for (const list of Object.values<string[]>(graph.jobs)) {
      for (const c of list) expect(names).toContain(c);
    }
  });

  it("a crates-only change skips web", () => {
    const r = run("crates/postapad-cli/src/main.rs");
    expect(r.jobs).toEqual({ web: false, rust: true, diff: true, desktop: true });
    expect(run("deny.toml").jobs.web).toBe(false);
  });

  it("a change to the relay crates alone runs the web job, which holds the real-relay e2e", () => {
    for (const f of [
      "crates/postapad-relay-core/src/relay.rs",
      "crates/postapad-relay-native/src/server.rs",
      "crates/postapad-protocol/src/lib.rs",
      "crates/postapad-chaos/src/lib.rs",
      "scripts/e2e/relay.mjs",
    ]) {
      expect(run(f).jobs.web, f).toBe(true);
      expect(run(f).jobs.rust, f).toBe(true);
    }
    // The Cloudflare host is not what that e2e runs against.
    expect(run("crates/postapad-relay-cf/src/host.rs").jobs.web).toBe(false);
  });

  it("splits the real-relay e2e so the chaos cases get a job limit above their summed case limits", () => {
    const y = jobs(all["_web.yml"]!);
    const minutes = (b: string): number => Number(/^ {4}timeout-minutes: (\d+)$/m.exec(b)?.[1]);
    expect(y["e2e-relay"]).toMatch(
      /playwright test -c playwright\.relay\.config\.ts share-relay collab-relay-log/,
    );
    expect(y["e2e-relay-chaos"]).toMatch(
      /playwright test -c playwright\.relay\.config\.ts share-chaos$/m,
    );
    expect(y["e2e-relay"]).not.toMatch(/share-chaos/);
    // The chaos cases' own limits add up to about 47 minutes.
    expect(minutes(y["e2e-relay-chaos"]!)).toBeGreaterThan(47);
    expect(minutes(y["e2e-relay"]!)).toBeLessThanOrEqual(30);
  });

  it("a web-only change skips rust and diff but rebuilds the desktop app", () => {
    expect(run("apps/web/src/main.tsx").jobs).toEqual({
      web: true,
      rust: false,
      diff: false,
      desktop: true,
    });
  });

  it("a remote backend change also runs the rust job, which tests it against postapad serve", () => {
    for (const f of [
      "apps/web/src/storage/remote-backend.ts",
      "apps/web/test/remote-conformance.test.ts",
    ]) {
      expect(run(f).jobs, f).toEqual({ web: true, rust: true, diff: false, desktop: true });
    }
    const rust = jobs(all["_rust.yml"]!)["rust"]!;
    const serverBuild = rust.search(/cargo build -p postapad-cli --features server/);
    expect(serverBuild).toBeGreaterThan(-1);
    expect(
      rust.search(/vitest\.mjs run .*apps\/web\/test\/remote-conformance\.test\.ts/),
    ).toBeGreaterThan(serverBuild);
  });

  it("an electron-only change runs only the desktop job", () => {
    expect(run("apps/electron/src/main/index.ts").jobs).toEqual({
      web: false,
      rust: false,
      diff: false,
      desktop: true,
    });
  });

  it("a core or fixtures change runs web, rust and diff", () => {
    for (const f of ["packages/core/src/index.ts", "fixtures/format/a.md"]) {
      expect(run(f).jobs, f).toEqual({ web: true, rust: true, diff: true, desktop: true });
    }
  });

  it("workflow, script and lockfile changes run everything", () => {
    for (const f of [
      ".github/workflows/ci.yml",
      "ci/components.json",
      "scripts/check-contrast.mjs",
      "package-lock.json",
      "package.json",
    ]) {
      expect(run(f).all, f).toBe(true);
      expect(Object.values(run(f).jobs), f).toEqual([true, true, true, true]);
    }
    expect(run("scripts/diff-fuzz.mjs").jobs).toEqual({
      web: false,
      rust: true,
      diff: true,
      desktop: false,
    });
    expect(run("Cargo.lock").jobs.web).toBe(false);
  });

  it("docs-only changes switch no component job on", () => {
    expect(run("README.md", "docs/FORMAT.md").jobs).toEqual({
      web: false,
      rust: false,
      diff: false,
      desktop: false,
    });
  });

  it("fails open on unknown input, unmapped files and API errors", () => {
    expect(computeJobs(null, graph).all).toBe(true);
    expect(run("brand-new-top-level-file.xyz").all).toBe(true);
    const env = { GITHUB_EVENT_NAME: "schedule", GITHUB_REPOSITORY: "o/r", GITHUB_TOKEN: "t" };
    return Promise.all([
      expect(changedFiles(env)).resolves.toBeNull(),
      expect(
        changedFiles({ ...env, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: "nope.json" }),
      ).rejects.toThrow(),
    ]);
  });

  it("treats a full file page as possibly truncated only at the cap", async () => {
    const page = (n: number) => Array.from({ length: n }, (_, i) => ({ filename: `a/${i}` }));
    const dir = mkdtempSync(join(tmpdir(), "ci-changes-"));
    const full = async () => page(100);
    const short = async () => page(3);
    const ev = join(dir, "ci-changes-event.json");
    writeFileSync(ev, JSON.stringify({ pull_request: { number: 7 } }));
    const env = {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_REPOSITORY: "o/r",
      GITHUB_TOKEN: "t",
      GITHUB_EVENT_PATH: ev,
    };
    expect(await changedFiles(env, short)).toHaveLength(3);
    expect(await changedFiles(env, full)).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });

  it("trusts a push compare only for a fast-forward below the file cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-changes-"));
    const ev = join(dir, "ci-changes-push.json");
    const env = {
      GITHUB_EVENT_NAME: "push",
      GITHUB_REPOSITORY: "o/r",
      GITHUB_TOKEN: "t",
      GITHUB_EVENT_PATH: ev,
      GITHUB_SHA: "b".repeat(64),
    };
    const files = (n: number) => Array.from({ length: n }, (_, i) => ({ filename: `a/${i}` }));
    const urls: string[] = [];
    const compare = (body: unknown) => async (url: string) => (urls.push(url), body);
    try {
      writeFileSync(ev, JSON.stringify({ before: "a".repeat(64), forced: false }));
      const renamed = [{ filename: "apps/web/x.ts", previous_filename: "crates/y.rs" }];
      expect(await changedFiles(env, compare({ status: "ahead", files: renamed }))).toEqual([
        "apps/web/x.ts",
        "crates/y.rs",
      ]);
      // One unpaginated request: compare lists files only on its first page.
      expect(urls).toEqual([`repos/o/r/compare/${"a".repeat(64)}...${"b".repeat(64)}`]);
      expect(await changedFiles(env, compare({ status: "ahead", files: files(299) }))).toHaveLength(
        299,
      );
      expect(await changedFiles(env, compare({ status: "ahead", files: files(300) }))).toBeNull();
      for (const status of ["diverged", "behind", "identical", undefined]) {
        expect(await changedFiles(env, compare({ status, files: files(1) })), status).toBeNull();
      }
      expect(await changedFiles(env, compare({ status: "ahead" }))).toBeNull();
      writeFileSync(ev, JSON.stringify({ before: "a".repeat(64), forced: true }));
      expect(await changedFiles(env, compare({ status: "ahead", files: files(1) }))).toBeNull();
      writeFileSync(ev, JSON.stringify({ before: "0".repeat(64) }));
      expect(await changedFiles(env, compare({ status: "ahead", files: files(1) }))).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("undeployed web changes on main", () => {
    const env = { GITHUB_REPOSITORY: "o/r", GITHUB_TOKEN: "t", GITHUB_SHA: "c".repeat(40) };
    const D = "d".repeat(40);
    /** Fake API: one successful deployment of D, then a compare of D...HEAD. */
    const api =
      (compare: unknown, deployments: unknown = [{ id: 1, sha: D }], state = "success") =>
      async (url: string) => {
        if (url.includes("/statuses")) return [{ state }];
        if (url.includes("/deployments?")) return deployments;
        if (url.includes("/compare/")) {
          if (compare instanceof Error) throw compare;
          return compare;
        }
        throw new Error(`unexpected ${url}`);
      };
    const ahead = (...names: string[]) => ({
      status: "ahead",
      files: names.map((filename) => ({ filename })),
    });
    // The head commit alone only touched the electron shell.
    const headOnly = computeJobs(["apps/electron/main.ts"], graph);

    it("picks the newest successful github-pages deployment", async () => {
      const urls: string[] = [];
      const fetchJson = async (url: string) => {
        urls.push(url);
        if (url.includes("/deployments?"))
          return [
            { id: 3, sha: "3".repeat(40) },
            { id: 2, sha: D },
          ];
        return [{ state: url.includes("/3/") ? "in_progress" : "success" }];
      };
      expect(await deployedSha(env, fetchJson)).toBe(D);
      expect(urls[0]).toBe("repos/o/r/deployments?environment=github-pages&per_page=30");
      expect(await deployedSha(env, api(null, []))).toBeNull();
      expect(await deployedSha(env, api(null, [{ id: 1, sha: D }], "failure"))).toBeNull();
    });

    it("turns web on when an electron-only commit sits on top of an undeployed web commit", async () => {
      const files = await undeployedFiles(
        env,
        api(ahead("apps/web/src/a.ts", "apps/electron/main.ts")),
      );
      expect(headOnly.jobs.web).toBe(false);
      const r = withUndeployedWeb(headOnly, files, graph);
      expect(r.jobs.web).toBe(true);
      expect(r.jobs.desktop).toBe(true);
      expect(r.all).toBe(false);
    });

    it("leaves web off when nothing web-related is undeployed", async () => {
      for (const compare of [{ status: "identical" }, ahead("apps/electron/main.ts")]) {
        const files = await undeployedFiles(env, api(compare));
        const r = withUndeployedWeb(headOnly, files, graph);
        expect(r.jobs.web).toBe(false);
        expect(r).toEqual(headOnly);
      }
    });

    it("runs everything when the deployed build cannot be determined", async () => {
      const bad = [
        { status: "diverged", files: [] },
        { status: "behind", files: [] },
        { status: "ahead" },
        { status: "ahead", files: Array.from({ length: 300 }, (_, i) => ({ filename: `a/${i}` })) },
      ];
      for (const compare of bad) {
        const files = await undeployedFiles(env, api(compare));
        expect(files).toBeNull();
        expect(withUndeployedWeb(headOnly, files, graph).all).toBe(true);
      }
      expect(await undeployedFiles(env, api(null, []))).toBeNull();
      await expect(undeployedFiles(env, api(new Error("HTTP 500")))).rejects.toThrow();
    });
  });

  it("matches globs and resolves dependents", () => {
    expect(globToRegExp("apps/web/**").test("apps/web/src/a.ts")).toBe(true);
    expect(globToRegExp("*.md").test("docs/a.md")).toBe(false);
    expect(globToRegExp("*.md").test("README.md")).toBe(true);
    expect(globToRegExp("scripts/diff-fuzz*").test("scripts/diff-fuzz.test.ts")).toBe(true);
    expect([...affectedComponents(["fixtures/x"], graph)].sort()).toEqual(
      ["core-rs", "core-ts", "diff", "electron", "fixtures", "rust", "web"].sort(),
    );
  });
});
