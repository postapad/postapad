#!/usr/bin/env node
// `npm run plugins:lock -w @postapad/web`: pins the first-party plugin packages of the plugins repository's build output
// (POSTAPAD_PLUGINS_SRC, default ../plugins/dist next to this checkout) in apps/web/plugins.lock.json and copies the
// pinned packages into the checked-in apps/web/plugins-bundled folder, which is what the build reads (so CI needs no
// plugins checkout). Build and sign the plugins first (in the plugins repository: npm run build, then npm run sign with
// the Postapad plugin key).
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FIRST_PARTY_IDS, computeLock } from "./lib/plugin-lock.mjs";

const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = resolve(process.env.POSTAPAD_PLUGINS_SRC ?? join(web, "../../../plugins/dist"));
const out = join(web, "plugins-bundled");
const names = readdirSync(dir).filter((n) => n.endsWith(".postapad-plugin"));
const lock = computeLock(FIRST_PARTY_IDS, names, (n) => readFileSync(join(dir, n)));
writeFileSync(join(web, "plugins.lock.json"), JSON.stringify(lock, null, 2) + "\n");
mkdirSync(out, { recursive: true });
for (const n of readdirSync(out)) if (n.endsWith(".postapad-plugin")) rmSync(join(out, n));
for (const p of lock.plugins) {
  copyFileSync(join(dir, p.source), join(out, p.source));
  console.log(`${p.id} ${p.version} ${p.sha256}`);
}
