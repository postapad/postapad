// Every origin-shared store name that belongs to a profile comes from core's profileStoreNames (through
// profiles/active.ts). A `postapad…` string literal anywhere else in apps/web/src is a stray name that would leak one
// profile's data into another: this test fails on it unless the literal is a device-wide name listed below.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

/** Device-wide literals (not per profile), exact value. */
const DEVICE_WIDE = new Set([
  "postapad:command-usage",
  "postapad:hint:new-note-chord",
  "postapad:print",
  "postapad:persist-asked",
  "postapad:update-rollback-dismissed:", // sessionStorage: the notice is about the installed layer, not a profile
  "postapad:sw",
  "postapad:remote-vaults", // servers and joined vaults: device-wide, public data only
  "postapad:peer-vaults", // vaults joined on paired home computers: device-wide like the pairing records, public data only
  "postapad:remote-open", // sessionStorage: the remote vault this tab runs on (like the tab's profile)
  "postapad:connect-draft", // sessionStorage: the server address kept over the reload of the connect dialog
  "postapad-trash", // OPFS quarantine folder inside a profile's own database folder
  "postapad-secrets", // remembered-secrets database (device-wide wrapping key)
  "postapad-print-root",
  "postapad-link-complete",
  "postapad-export-", // export file name
  "postapad-version", // <meta name>
  "postapad-commit", // <meta name>
  "postapad-built", // <meta name>
  "postapad-", // generic database-name prefix check
  "postapad:git-token:v1:", // AES-GCM additional data of the wrapped git token (not a store name)
  "postapad", // message namespace tag
  "postapad-demo", // message type of the demo build's bridge to the page around it
  "postapad-transfers", // received-transfers database: sharing is device-wide, like the paired devices
  "postapad-transfers-contract-", // test hook: throwaway database of the store contract check
  "postapad:share-receive", // Web Lock: the one tab that listens for incoming transfers on this device
  "postapad:test-scan", // E2E-only window event that feeds a scanned pairing code
  "postapad-e2e", // relay client name of the E2E link hook
  "postapad-web", // relay client name (and the generator prefix of a share file): not a store name
  "postapad-web ", // generator string before the version
  "postapad:debug-level", // the debug log level of this device
  "postapad:debug", // BroadcastChannel of the debug log: the log is per window and device, not per profile
  "postapad-debug-log", // window name of the debug window
  "postapad-debug-", // file name of the exported debug log
]);

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

const stripComments = (s: string): string =>
  s
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(new RegExp(String.fromCharCode(13) + "?" + String.fromCharCode(10)))
    .map((line) => line.replace(/\s\/\/\s.*$/, "").replace(/^\s*\/\/.*$/, ""))
    .join(String.fromCharCode(10));

describe("profile store names", () => {
  it("no stray postapad store-name literal outside the profiles module", () => {
    const stray: string[] = [];
    for (const file of sources(SRC)) {
      const rel = relative(SRC, file).split(String.fromCharCode(92)).join("/");
      // The demo seeds the default profile's own names before the app loads (seed.test.ts checks them against core).
      if (rel.startsWith("profiles/") || rel.startsWith("desktop/") || rel === "demo/seed.ts")
        continue;
      const text = stripComments(readFileSync(file, "utf8"));
      for (const m of text.matchAll(/(["'`])(postapad[^"'`\n]*)\1/g)) {
        const value = m[2]!.replace(/\$\{[^}]*\}.*$/, "");
        if (!DEVICE_WIDE.has(m[2]!) && !DEVICE_WIDE.has(value)) stray.push(`${rel}: ${m[2]}`);
      }
      for (const m of text.matchAll(/`(postapad[^`\n]*)`/g)) {
        const value = m[1]!.replace(/\$\{[^}]*\}.*$/, "");
        if (!DEVICE_WIDE.has(m[1]!) && !DEVICE_WIDE.has(value)) stray.push(`${rel}: ${m[1]}`);
      }
    }
    expect([...new Set(stray)]).toEqual([]);
  });
});
