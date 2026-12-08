import { describe, expect, it } from "vitest";
import {
  computeLock,
  parseLock,
  sha256Hex,
  trustedKeyIds,
  verifyLock,
} from "../scripts/lib/plugin-lock.mjs";
import { e2ePluginKeyId } from "../scripts/lib/e2e-plugin-key.mjs";
import { E2E_PLUGIN_KEY_ID } from "../src/plugins/bundled";
import { readFileSync } from "node:fs";
import { bundledPluginsPlugin, BUNDLED_PLUGINS_DIR } from "../vite-plugin-bundled-plugins";

const bytes = (s: string) => Buffer.from(s);
const entry = (id: string, v: string, body: string) => ({
  id,
  version: v,
  sha256: sha256Hex(bytes(body)),
  source: `${id}-${v}.postapad-plugin`,
});

describe("plugins.lock.json", () => {
  it("the committed file parses and lists the four first-party plugins at their pinned versions", () => {
    const lock = parseLock(readFileSync(new URL("../plugins.lock.json", import.meta.url), "utf8"));
    expect(
      lock.plugins.map((p: { id: string; version: string }) => `${p.id}@${p.version}`),
    ).toEqual(["cat@0.1.0", "kanban@1.0.0", "gantt@0.1.0", "stickies@0.1.0"]);
  });

  it("rejects malformed locks", () => {
    expect(() => parseLock("nope")).toThrow(/JSON/);
    expect(() => parseLock('{"schema":2,"plugins":[]}')).toThrow(/schema/);
    const ok = entry("cat", "0.1.0", "x");
    expect(() =>
      parseLock(JSON.stringify({ schema: 1, plugins: [{ ...ok, sha256: "abc" }] })),
    ).toThrow(/sha256/);
    expect(() =>
      parseLock(
        JSON.stringify({ schema: 1, plugins: [{ ...ok, source: "../evil.postapad-plugin" }] }),
      ),
    ).toThrow(/source/);
    expect(() => parseLock(JSON.stringify({ schema: 1, plugins: [ok, ok] }))).toThrow(/duplicate/);
  });

  it("verifyLock passes on matching bytes and names every mismatch or missing file", () => {
    const lock = {
      schema: 1 as const,
      plugins: [
        entry("cat", "0.1.0", "cat bytes"),
        entry("kanban", "0.1.0", "k"),
        entry("gantt", "0.1.0", "g"),
      ],
    };
    const files: Record<string, Buffer> = {
      "cat-0.1.0.postapad-plugin": bytes("cat bytes"),
      "kanban-0.1.0.postapad-plugin": bytes("TAMPERED"),
    };
    const problems = verifyLock(lock, (n: string) => files[n] ?? null);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/kanban.*sha256/);
    expect(problems[1]).toMatch(/gantt.*missing/);
    expect(
      verifyLock({ schema: 1, plugins: lock.plugins.slice(0, 1) }, (n: string) => files[n] ?? null),
    ).toEqual([]);
  });

  it("computeLock picks the newest version and hashes it", () => {
    const names = [
      "cat-0.1.0.postapad-plugin",
      "cat-0.10.0.postapad-plugin",
      "cat-0.2.0.postapad-plugin",
      "kanban-0.1.0.postapad-plugin",
      "index.json",
    ];
    const lock = computeLock(["cat", "kanban"], names, (n: string) => bytes(n));
    expect(lock.plugins[0]).toMatchObject({
      id: "cat",
      version: "0.10.0",
      sha256: sha256Hex(bytes("cat-0.10.0.postapad-plugin")),
    });
    expect(lock.plugins[1]?.version).toBe("0.1.0");
    expect(() => computeLock(["stickies"], names, () => bytes(""))).toThrow(/stickies/);
  });

  it("reads key ids from trusted-keys.ts and keeps the test key id in step with its script", () => {
    expect(
      trustedKeyIds(
        `export const POSTAPAD_PLUGIN_KEY_IDS: readonly string[] = ["${"0123456789abcdef".repeat(4)}"];`,
      ),
    ).toEqual(["0123456789abcdef".repeat(4)]);
    // A 16-character prefix is no key id.
    expect(
      trustedKeyIds(
        'export const POSTAPAD_PLUGIN_KEY_IDS: readonly string[] = ["0123456789abcdef"];',
      ),
    ).toEqual([]);
    expect(trustedKeyIds("export const POSTAPAD_PLUGIN_KEY_IDS: readonly string[] = [];")).toEqual(
      [],
    );
    expect(E2E_PLUGIN_KEY_ID).toBe(e2ePluginKeyId());
  });

  it("the checked-in plugins-bundled folder holds exactly the bytes the lock pins", () => {
    const lock = parseLock(readFileSync(new URL("../plugins.lock.json", import.meta.url), "utf8"));
    expect(
      verifyLock(lock, (n: string) => {
        try {
          return readFileSync(`${BUNDLED_PLUGINS_DIR}/${n}`);
        } catch {
          return null;
        }
      }),
    ).toEqual([]);
  });

  it("a production build with the Postapad key id emits the four packages; the demo build ships none and is silent", () => {
    expect(
      trustedKeyIds(
        readFileSync(new URL("../src/plugins/ui/trusted-keys.ts", import.meta.url), "utf8"),
      ),
    ).toEqual(["9e007e25ae0515897d6f4192e5d934bc9e56fbf716c516990805ed288556cd48"]);
    const run = (demo: boolean) => {
      const warnings: string[] = [];
      const emitted: string[] = [];
      const hook = bundledPluginsPlugin(demo, false).generateBundle as (this: unknown) => void;
      hook.call({
        warn: (m: string) => warnings.push(m),
        emitFile: (f: { fileName: string }) => emitted.push(f.fileName),
      });
      return { warnings, emitted };
    };
    const prod = run(false);
    expect(prod.warnings).toEqual([]);
    expect(prod.emitted).toEqual([
      "plugins/cat-0.1.0.postapad-plugin",
      "plugins/kanban-1.0.0.postapad-plugin",
      "plugins/gantt-0.1.0.postapad-plugin",
      "plugins/stickies-0.1.0.postapad-plugin",
      "plugins/bundled.json",
    ]);
    expect(run(true)).toEqual({ warnings: [], emitted: [] });
  });

  it("an e2e build emits the four packages and the lock from the checked-in folder", () => {
    const emitted: string[] = [];
    const hook = bundledPluginsPlugin(false, true).generateBundle as (this: unknown) => void;
    hook.call({
      warn: () => undefined,
      emitFile: (f: { fileName: string }) => emitted.push(f.fileName),
    });
    expect(emitted).toEqual([
      "plugins/cat-0.1.0.postapad-plugin",
      "plugins/kanban-1.0.0.postapad-plugin",
      "plugins/gantt-0.1.0.postapad-plugin",
      "plugins/stickies-0.1.0.postapad-plugin",
      "plugins/bundled.json",
    ]);
  });
});
