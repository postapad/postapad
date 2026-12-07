import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { VaultRef } from "@postapad/core";
import { createBoundary, type BackendBoundary } from "./boundary";
import { SidecarHost } from "./sidecar/host";
import type { FolderPrompt } from "./vault/folder-prompt";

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
  vaultsFile?: string,
): {
  boundary: BackendBoundary;
  changed: (VaultRef | null)[];
  errors: string[];
  shown: string[];
  opened: string[];
  forgotten: string[];
  /** Every "open this folder?" question, in order. */
  asked: FolderPrompt[];
  /** Answers for the next questions (true = the ok button); an empty queue answers true. */
  answers: boolean[];
  /** What the folder picker returns next. */
  pick: { path: string | null };
  /** The documents folder (the default vault is `Postapad` inside it). */
  documents: string;
} {
  const asked: FolderPrompt[] = [];
  const answers: boolean[] = [];
  const pick: { path: string | null } = { path: null };
  const changed: (VaultRef | null)[] = [];
  const errors: string[] = [];
  const shown: string[] = [];
  const opened: string[] = [];
  const forgotten: string[] = [];
  let n = 0;
  const base = tmp();
  const boundary = createBoundary({
    ports: {
      frame: () => undefined,
      chooseFolder: () => Promise.resolve(pick.path),
      confirm: (_w, prompt) => {
        asked.push(prompt);
        return Promise.resolve(prompt.ok !== null && (answers.shift() ?? true));
      },
      showError: (_w, m) => errors.push(m),
      showItemInFolder: (p) => {
        shown.push(p);
      },
      openPath: (p) => {
        opened.push(p);
        return Promise.resolve();
      },
      vaultChanged: (ref) => changed.push(ref),
      fatal: () => undefined,
      opening: () => undefined,
    },
    log: { setVault: () => undefined, info: () => undefined, error: () => undefined } as never,
    host: { bin: "unused", env: { ...process.env }, handshakeMs },
    vaultsFile: vaultsFile ?? join(base, "vaults.json"),
    documentsDir: base,
    onVaultForgotten: (id) => forgotten.push(id),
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
  return {
    boundary,
    changed,
    errors,
    shown,
    opened,
    forgotten,
    asked,
    answers,
    pick,
    documents: base,
  };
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

describe("forgetting a vault", () => {
  it("tells the owner of per-vault secrets so the GitHub token is dropped", async () => {
    const r = rig([{}]);
    await r.boundary.vault.forget("v-1");
    expect(r.forgotten).toEqual(["v-1"]);
  });
});

describe("revealing a note or the vault in the file manager", () => {
  const ULID = "01JFD3R0000000000000000002";

  it("resolves the note through the sidecar and shows its file inside the vault", async () => {
    const r = rig([{}]);
    const folder = tmp();
    await r.boundary.startup(folder);
    await r.boundary.vault.reveal(ULID);
    expect(r.shown).toEqual([join(folder, "a", "b.md")]);
    expect(r.opened).toEqual([]);
    await r.boundary.shutdown();
  });

  it("opens the vault folder itself when no note is named", async () => {
    const r = rig([{}]);
    const folder = tmp();
    await r.boundary.startup(folder);
    await r.boundary.vault.reveal(undefined);
    expect(r.opened).toEqual([folder]);
    expect(r.shown).toEqual([]);
    await r.boundary.shutdown();
  });

  it("refuses a note id the vault does not know", async () => {
    const r = rig([{}]);
    await r.boundary.startup(tmp());
    await expect(r.boundary.vault.reveal("00000000000000000000000000")).rejects.toThrow();
    expect(r.shown).toEqual([]);
    await r.boundary.shutdown();
  });

  it("refuses a path that would leave the vault", async () => {
    for (const path of ["../outside.md", "a/../../outside.md"]) {
      const r = rig([{ FAKE_LOCATE_PATH: path }]);
      await r.boundary.startup(tmp());
      await expect(r.boundary.vault.reveal(ULID)).rejects.toThrow("outside-vault");
      expect(r.shown).toEqual([]);
      await r.boundary.shutdown();
    }
  });

  it("does nothing while no vault is open", async () => {
    const r = rig([]);
    await r.boundary.vault.reveal(ULID);
    expect(r.shown).toEqual([]);
    expect(r.opened).toEqual([]);
  });
});

/** Makes `dir` look like a vault the storage engine has opened (the fake engine writes nothing). */
function markVault(dir: string, id = "01ARZ3NDEKTSV4RRFFQ69G5FAV"): void {
  mkdirSync(join(dir, ".postapad"), { recursive: true });
  writeFileSync(join(dir, ".postapad", "vault.json"), JSON.stringify({ postapadVault: 1, id }));
}

describe("asking before a folder becomes the vault", () => {
  it("asks about a folder with other files and opens nothing when the answer is no", async () => {
    const r = rig([{}]);
    const folder = tmp();
    writeFileSync(join(folder, "package.json"), "{}");
    writeFileSync(join(folder, "README.md"), "# x");
    r.pick.path = folder;
    r.answers.push(false);
    expect(await r.boundary.vault.choose(1)).toBeNull();
    expect(r.asked).toHaveLength(1);
    expect(r.asked[0]).toMatchObject({
      type: "warning",
      defaultCancel: true,
      ok: "Use this folder anyway",
    });
    expect(r.asked[0]?.detail).toContain(folder);
    expect(r.asked[0]?.detail).toContain("package.json");
    expect(r.changed).toEqual([]);
    expect(await r.boundary.vault.current()).toBeNull();
    r.pick.path = folder;
    expect(await r.boundary.vault.choose(1)).toMatchObject({ available: true });
    await r.boundary.shutdown();
  });

  it("asks before the default folder is used, also when another folder already has its name", async () => {
    const r = rig([{}, {}]);
    const def = join(r.documents, "Postapad");
    r.answers.push(false);
    expect(await r.boundary.vault.openDefault()).toBeNull();
    expect(r.asked[0]).toMatchObject({ message: "Create a new vault here?", ok: "Create vault" });
    mkdirSync(def);
    writeFileSync(join(def, "notes.txt"), "x");
    r.answers.push(false);
    expect(await r.boundary.vault.openDefault()).toBeNull();
    expect(r.asked[1]?.message).toContain("not empty");
    expect(r.changed).toEqual([]);
    await r.boundary.shutdown();
  });

  it("asks before a recent vault opens, and says what changed since", async () => {
    const r = rig([{}, {}, {}]);
    const a = tmp();
    const b = tmp();
    markVault(a);
    expect(await r.boundary.startup(a)).toEqual({ state: "opened" });
    expect(await r.boundary.startup(b)).toEqual({ state: "opened" });
    const [, recentA] = await r.boundary.vault.recent();
    r.answers.push(false);
    expect(await r.boundary.vault.open(recentA?.id ?? "")).toBeNull();
    expect(r.asked[0]).toMatchObject({
      message: "Open the vault you used before?",
      type: "question",
    });
    rmSync(join(a, ".postapad"), { recursive: true });
    writeFileSync(join(a, "x.md"), "x");
    r.answers.push(false);
    expect(await r.boundary.vault.open(recentA?.id ?? "")).toBeNull();
    expect(r.asked[1]?.detail).toContain("vault data (.postapad) is gone");
    await r.boundary.shutdown();
  });

  it("re-opens the last vault at start-up only when it is still the same vault", async () => {
    const vault = tmp();
    const list = join(tmp(), "vaults.json");
    markVault(vault);
    const first = rig([{}], 10_000, list);
    expect(await first.boundary.startup(vault)).toEqual({ state: "opened" });
    await first.boundary.shutdown();

    const same = rig([{}], 10_000, list);
    expect(await same.boundary.startup(null)).toEqual({ state: "opened" });
    await same.boundary.shutdown();

    // Another vault now sits in the folder (a different id): the chooser decides, not start-up.
    markVault(vault, "01BX5ZZKBKACTAV9WEVGEMMVRZ");
    const replaced = rig([{}], 10_000, list);
    expect(await replaced.boundary.startup(null)).toEqual({ state: "empty" });
    expect(replaced.changed).toEqual([]);
    await replaced.boundary.shutdown();

    // Its vault data is gone and other files are there (the folder was reused for something else).
    rmSync(join(vault, ".postapad"), { recursive: true });
    writeFileSync(join(vault, "package.json"), "{}");
    const gone = rig([{}], 10_000, list);
    expect(await gone.boundary.startup(null)).toEqual({ state: "empty" });
    await gone.boundary.shutdown();
  });

  it("keeps reopening a vault at start-up after it was moved and opened at its new place", async () => {
    const list = join(tmp(), "vaults.json");
    const from = join(tmp(), "from");
    mkdirSync(from);
    markVault(from);
    const first = rig([{}], 10_000, list);
    expect(await first.boundary.startup(from)).toEqual({ state: "opened" });
    await first.boundary.shutdown();

    const to = join(tmp(), "to");
    mkdirSync(to);
    markVault(to);
    rmSync(from, { recursive: true });
    const moved = rig([{}], 10_000, list);
    moved.pick.path = to;
    expect(await moved.boundary.vault.choose(1)).toMatchObject({ name: "to" });
    expect(moved.asked[0]?.detail).not.toContain("another location");
    await moved.boundary.shutdown();

    const later = rig([{}], 10_000, list);
    expect(await later.boundary.startup(null)).toEqual({ state: "opened" });
    expect(await later.boundary.vault.current()).toMatchObject({ name: "to" });
    await later.boundary.shutdown();
  });
});
