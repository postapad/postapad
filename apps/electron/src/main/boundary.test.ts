import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { VaultRef } from "@postapad/core";
import { createBoundary, type BackendBoundary } from "./boundary";
import { SidecarHost } from "./sidecar/host";

const fake = join(dirname(fileURLToPath(import.meta.url)), "sidecar", "fake-sidecar.mjs");
const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "postapad-boundary-"));
  dirs.push(d);
  return d;
};

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

/** `envs[n]` is the extra environment of the n-th sidecar the boundary starts. */
function rig(
  envs: Record<string, string>[],
  handshakeMs = 10_000,
): {
  boundary: BackendBoundary;
  changed: (VaultRef | null)[];
  errors: string[];
} {
  const changed: (VaultRef | null)[] = [];
  const errors: string[] = [];
  let n = 0;
  const base = tmp();
  const boundary = createBoundary({
    ports: {
      frame: () => undefined,
      chooseFolder: () => Promise.resolve(null),
      showError: (_w, m) => errors.push(m),
      showItemInFolder: () => undefined,
      openPath: () => Promise.resolve(),
      vaultChanged: (ref) => changed.push(ref),
      fatal: () => undefined,
      opening: () => undefined,
    },
    log: { setVault: () => undefined, info: () => undefined, error: () => undefined } as never,
    host: { bin: "unused", env: { ...process.env }, handshakeMs },
    vaultsFile: join(base, "vaults.json"),
    documentsDir: base,
    forbidden: {
      platform: process.platform,
      home: base,
      userData: base,
      appInstall: base,
      systemDirs: [],
    },
    makeHost: (opts, ports) => {
      const extra = envs[n++] ?? {};
      return new SidecarHost(
        {
          ...opts,
          env: { ...opts.env, ...extra },
          // The quit grace shrinks to a blink; every other timer is real.
          setTimer: (fn, ms) => {
            const t = setTimeout(fn, ms === 5000 ? 20 : ms);
            return () => {
              clearTimeout(t);
            };
          },
          spawnFn: (_bin, args, o) => spawn(process.execPath, [fake, ...args], o) as never,
        },
        ports,
      );
    },
  });
  return { boundary, changed, errors };
}

describe("boundary start-up and vault switches", () => {
  it("restores the previous vault after a failed switch and tells the windows", async () => {
    const r = rig([{}, { FAKE_EXIT_AT_START: "3" }, {}]);
    expect(await r.boundary.startup(tmp())).toEqual({ state: "opened" });
    const first = r.changed.at(-1);
    expect(first).toMatchObject({ available: true });
    r.changed.length = 0;
    const failed = await r.boundary.startup(tmp());
    expect(failed).toEqual({ state: "failed", message: "The vault folder is not available." });
    expect(r.changed).toEqual([first]); // the windows reload against the restored vault
    expect(await r.boundary.vault.current()).toEqual(first);
    expect(r.errors).toEqual([]); // start-up reports through its result, not a dialog
    await r.boundary.shutdown();
  });

  it("gives up on a sidecar that never answers and reports it as text", async () => {
    const r = rig([{ FAKE_HANG: "1" }], 150);
    const res = await r.boundary.startup(tmp());
    expect(res).toMatchObject({ state: "failed" });
    expect(res.state === "failed" && res.message).toContain("did not answer");
    expect(await r.boundary.vault.current()).toBeNull();
    await r.boundary.shutdown();
  });

  it("quits at once while the first handshake is still waiting", async () => {
    const r = rig([{ FAKE_HANG: "1" }]);
    const t0 = Date.now();
    const starting = r.boundary.startup(tmp());
    await new Promise((resolve) => setTimeout(resolve, 30));
    await r.boundary.shutdown();
    expect(Date.now() - t0).toBeLessThan(2000);
    expect((await starting).state).toBe("failed");
    expect(r.errors).toEqual([]);
  });
});
