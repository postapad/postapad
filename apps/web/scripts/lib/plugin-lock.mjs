// The pinned list of first-party plugin packages (apps/web/plugins.lock.json): which signed package of the plugins
// repository the app ships, by SHA-256. Pure functions, used by the build (vite-plugin-bundled-plugins.ts) and by
// `npm run plugins:lock`; unit-tested in test/plugin-lock.test.ts.
import { createHash } from "node:crypto";

export const FIRST_PARTY_IDS = ["cat", "kanban", "gantt", "stickies"];
const ID_RE = /^[a-z][a-z0-9-]{0,63}$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const SOURCE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.postapad-plugin$/;

export const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Parses and validates the lock file text. Throws an Error that names the problem. */
export function parseLock(text) {
  let o;
  try {
    o = JSON.parse(text);
  } catch {
    throw new Error("plugins.lock.json is not valid JSON");
  }
  if (!o || o.schema !== 1 || !Array.isArray(o.plugins))
    throw new Error('plugins.lock.json: expected {"schema":1,"plugins":[...]}');
  const seen = new Set();
  for (const p of o.plugins) {
    const where = `plugins.lock.json: ${p && p.id}`;
    if (!p || !ID_RE.test(p.id) || seen.has(p.id)) throw new Error(`${where}: bad or duplicate id`);
    seen.add(p.id);
    if (!VERSION_RE.test(p.version)) throw new Error(`${where}: bad version`);
    if (!HASH_RE.test(p.sha256))
      throw new Error(`${where}: sha256 must be 64 lower-case hex characters`);
    if (!SOURCE_RE.test(p.source) || p.source !== `${p.id}-${p.version}.postapad-plugin`)
      throw new Error(`${where}: source must be ${p.id}-${p.version}.postapad-plugin`);
  }
  return o;
}

/** Problems (strings) found when the package files do not match the lock; empty when all is well. `read(source)` returns bytes or null. */
export function verifyLock(lock, read) {
  const problems = [];
  for (const p of lock.plugins) {
    const bytes = read(p.source);
    if (!bytes) problems.push(`${p.id}: ${p.source} is missing from the bundled plugins folder`);
    else if (sha256Hex(bytes) !== p.sha256)
      problems.push(
        `${p.id}: ${p.source} has sha256 ${sha256Hex(bytes)}, the lock expects ${p.sha256}`,
      );
  }
  return problems;
}

const cmpVersion = (a, b) => {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
};

/** A new lock for `ids` from the file names in `names` (the newest version of each) and their bytes via `read`. */
export function computeLock(ids, names, read) {
  const plugins = [];
  for (const id of ids) {
    const re = new RegExp(String.raw`^${id}-(\d+\.\d+\.\d+)\.postapad-plugin$`);
    const found = names
      .map((n) => [n, re.exec(n)])
      .filter(([, m]) => m)
      .map(([n, m]) => ({ n, v: m[1] }));
    if (found.length === 0)
      throw new Error(`no ${id}-<version>.postapad-plugin in the plugins build output`);
    found.sort((a, b) => cmpVersion(a.v, b.v));
    const best = found[found.length - 1];
    plugins.push({ id, version: best.v, sha256: sha256Hex(read(best.n)), source: best.n });
  }
  return { schema: 1, plugins };
}

/** The key ids listed in the text of trusted-keys.ts (`POSTAPAD_PLUGIN_KEY_IDS = [ "…", … ]`). */
export function trustedKeyIds(tsSource) {
  const m = /POSTAPAD_PLUGIN_KEY_IDS[^=]*=\s*\[([^\]]*)\]/.exec(tsSource);
  if (!m) throw new Error("POSTAPAD_PLUGIN_KEY_IDS not found in trusted-keys.ts");
  return [...m[1].matchAll(/["']([0-9a-f]{64})["']/g)].map((x) => x[1]);
}
