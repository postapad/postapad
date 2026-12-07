import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { folderPrompt } from "./folder-prompt";
import { isPlainKnownVault, readFolderState, WALK_LIMIT, type FolderState } from "./folder-state";
import type { VaultEntry } from "./store";

const ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OTHER_ID = "01BX5ZZKBKACTAV9WEVGEMMVRZ";
const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "postapad-folder-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

const mark = (dir: string, json: unknown = { postapadVault: 1, id: ID }): void => {
  mkdirSync(join(dir, ".postapad"), { recursive: true });
  writeFileSync(
    join(dir, ".postapad", "vault.json"),
    typeof json === "string" ? json : JSON.stringify(json),
  );
};
const entry = (path: string, vaultId?: string): VaultEntry => ({
  id: "e1",
  path,
  name: "V",
  lastOpenedAt: Date.UTC(2026, 11, 1, 12),
  ...(vaultId === undefined ? {} : { vaultId }),
});
const read = (dir: string, known: VaultEntry[] = []): Promise<FolderState> =>
  readFolderState(dir, known, process.platform === "win32");

describe("what a folder holds before it becomes a vault", () => {
  it("(0) a missing folder", async () => {
    const s = await read(join(tmp(), "Postapad"));
    expect(s.kind).toBe("missing");
  });

  it("(0) an empty folder; OS files do not count", async () => {
    const d = tmp();
    writeFileSync(join(d, "desktop.ini"), "");
    writeFileSync(join(d, ".DS_Store"), "");
    const s = await read(d);
    expect(s).toMatchObject({ kind: "empty", marker: "none", items: 0 });
  });

  it("(0) an empty folder with an unfinished .postapad from an earlier open", async () => {
    const d = tmp();
    mkdirSync(join(d, ".postapad", "tmp"), { recursive: true });
    expect(await read(d)).toMatchObject({ kind: "empty", marker: "partial" });
  });

  it("(1, 2) a folder with other files, never a vault; counts and project signs", async () => {
    const d = tmp();
    mkdirSync(join(d, ".git"));
    mkdirSync(join(d, "node_modules", "x"), { recursive: true });
    writeFileSync(join(d, "node_modules", "x", "README.md"), "");
    writeFileSync(join(d, "package.json"), "{}");
    writeFileSync(join(d, "a.md"), "");
    mkdirSync(join(d, ".hidden"));
    writeFileSync(join(d, ".hidden", "skipped.md"), "");
    const s = await read(d);
    expect(s).toMatchObject({
      kind: "foreign",
      marker: "none",
      markdown: 2,
      otherFiles: 1,
      capped: false,
    });
    expect(s.items).toBe(5);
    expect(s.projectMarkers).toEqual([".git", "package.json", "node_modules"]);
  });

  it("(2) a folder once used as a vault whose .postapad is gone", async () => {
    const d = tmp();
    writeFileSync(join(d, "a.md"), "");
    const s = await read(d, [entry(d, ID)]);
    expect(s).toMatchObject({ kind: "foreign", replacedHere: true });
  });

  it("(3) a vault not opened here before", async () => {
    const d = tmp();
    mark(d);
    writeFileSync(join(d, "n.md"), "");
    expect(await read(d)).toMatchObject({ kind: "vault-new", marker: "ok", vaultId: ID });
  });

  it("(3) a copy of a vault opened elsewhere; a folder it was moved away from does not count", async () => {
    const d = tmp();
    mark(d);
    const copyOf = tmp();
    mark(copyOf);
    const s = await read(d, [entry(copyOf, ID)]);
    expect(s.kind).toBe("vault-new");
    expect(s.knownElsewhere?.path).toBe(copyOf);
    const movedFrom = join(tmp(), "old");
    expect((await read(d, [entry(movedFrom, ID)])).knownElsewhere).toBeNull();
  });

  it("(4) the moved vault, once opened at its new place, reopens at start-up", async () => {
    const d = tmp();
    mark(d);
    const s = await read(d, [entry(d, ID), { ...entry(join(tmp(), "old"), ID), id: "e2" }]);
    expect(isPlainKnownVault(s)).toBe(true);
    // A copy that still exists is mentioned when chosen, but does not stop start-up either.
    const copy = tmp();
    mark(copy);
    expect(isPlainKnownVault(await read(d, [entry(d, ID), { ...entry(copy, ID), id: "e2" }]))).toBe(
      true,
    );
  });

  it("matches a recent entry whatever the letter case, on a case-insensitive disk", async () => {
    const d = tmp();
    mark(d);
    const s = await readFolderState(d, [entry(d.toUpperCase(), ID)], true);
    expect(s.kind).toBe("vault-known");
  });

  it("(3) another vault where a known one used to be", async () => {
    const d = tmp();
    mark(d, { postapadVault: 1, id: OTHER_ID });
    expect(await read(d, [entry(d, ID)])).toMatchObject({ kind: "vault-new", replacedHere: true });
  });

  it("(4) the vault opened here before", async () => {
    const d = tmp();
    mark(d);
    const s = await read(d, [entry(d, ID)]);
    expect(s).toMatchObject({ kind: "vault-known", replacedHere: false });
    expect(isPlainKnownVault(s)).toBe(true);
    // An entry from before ids were recorded is trusted by its path.
    expect(isPlainKnownVault(await read(d, [entry(d)]))).toBe(true);
  });

  it("(3, 4) a damaged or newer vault.json", async () => {
    const d = tmp();
    mark(d, "{not json");
    expect(await read(d)).toMatchObject({ kind: "vault-new", marker: "invalid" });
    // Damaged where a known vault was: reported as damaged, not as gone or replaced; start-up does not open it.
    const known = await read(d, [entry(d, ID)]);
    expect(known).toMatchObject({ kind: "vault-known", marker: "invalid", replacedHere: false });
    expect(isPlainKnownVault(known)).toBe(false);
    const text = folderPrompt(known, d, false, "en").detail;
    expect(text).toContain("cannot be read");
    expect(text).not.toContain("is gone");
    expect(text).not.toContain("different vault");
    mark(d, { postapadVault: 2, id: ID });
    const s = await read(d, [entry(d, ID)]);
    expect(s).toMatchObject({ kind: "vault-known", marker: "newer" });
    expect(isPlainKnownVault(s)).toBe(false);
  });

  it("vaults inside the folder, and the folder inside a vault", async () => {
    const outer = tmp();
    mark(outer);
    const inner = join(outer, "inner");
    mkdirSync(inner);
    mark(inner, { postapadVault: 1, id: OTHER_ID });
    writeFileSync(join(inner, "n.md"), "");
    expect((await read(outer)).nestedVaults).toBe(1);
    const s = await read(inner, [entry(inner, OTHER_ID)]);
    expect(s.insideVault).toBe(true);
    expect(isPlainKnownVault(s)).toBe(false);
  });

  it("does not follow links below the folder, and refuses a .postapad that is a link", async () => {
    const d = tmp();
    const elsewhere = tmp();
    mark(elsewhere);
    writeFileSync(join(elsewhere, "far.md"), "");
    symlinkSync(elsewhere, join(d, "linked"), "junction");
    writeFileSync(join(d, "a.md"), "");
    const s = await read(d);
    expect(s).toMatchObject({ kind: "foreign", markdown: 1, nestedVaults: 0 });
    const v = tmp();
    symlinkSync(join(elsewhere, ".postapad"), join(v, ".postapad"), "junction");
    expect(await read(v)).toMatchObject({ kind: "blocked", blocked: "marker-not-folder" });
  });

  it("names another note app as a fact, not as a mistake", async () => {
    const d = tmp();
    mkdirSync(join(d, ".obsidian"));
    writeFileSync(join(d, "n.md"), "");
    const s = await read(d);
    expect(s).toMatchObject({ kind: "foreign", projectMarkers: [], otherApps: ["Obsidian"] });
    expect(folderPrompt(s, d, false, "en").detail).toContain("Obsidian uses this folder too");
  });

  it("cannot be used: a file, or a .postapad that is a file", async () => {
    const d = tmp();
    writeFileSync(join(d, "f"), "");
    expect(await read(join(d, "f"))).toMatchObject({ kind: "blocked", blocked: "not-folder" });
    writeFileSync(join(d, ".postapad"), "");
    expect(await read(d)).toMatchObject({ kind: "blocked", blocked: "marker-not-folder" });
  });

  it("stops counting in a very large folder and says so", async () => {
    const d = tmp();
    const big = join(d, "g0");
    mkdirSync(big);
    for (let j = 0; j <= WALK_LIMIT; j++) writeFileSync(join(big, `${String(j)}.md`), "");
    const s = await read(d);
    expect(s.capped).toBe(true);
    expect(s.markdown).toBeLessThanOrEqual(WALK_LIMIT);
    expect(folderPrompt(s, d, false, "en").detail).toContain("at least");
  }, 60_000);
});

describe("the question asked for each state", () => {
  const base: FolderState = {
    kind: "foreign",
    marker: "none",
    vaultId: null,
    items: 3,
    markdown: 1,
    otherFiles: 2,
    capped: false,
    projectMarkers: [],
    otherApps: [],
    nestedVaults: 0,
    insideVault: false,
    knownHere: null,
    knownElsewhere: null,
    replacedHere: false,
  };
  const P = "C:\\Users\\u\\Documents\\Postapad";

  it("has an answer for every state, in English and Korean, and shows the path", () => {
    const kinds: FolderState["kind"][] = [
      "missing",
      "empty",
      "foreign",
      "vault-new",
      "vault-known",
      "blocked",
    ];
    for (const kind of kinds) {
      for (const lang of ["en", "ko"] as const) {
        const p = folderPrompt({ ...base, kind, blocked: "unreadable" }, P, true, lang);
        expect(p.message).not.toBe("");
        expect(p.detail.startsWith(P)).toBe(true);
        expect(p.cancel).not.toBe("");
      }
    }
  });

  it("makes cancel the default for risky folders", () => {
    expect(folderPrompt({ ...base, kind: "empty" }, P, false, "en").defaultCancel).toBe(false);
    expect(folderPrompt({ ...base, kind: "foreign" }, P, false, "en").defaultCancel).toBe(true);
    expect(folderPrompt({ ...base, kind: "vault-new" }, P, false, "en").defaultCancel).toBe(true);
    expect(folderPrompt({ ...base, kind: "vault-known" }, P, false, "en").defaultCancel).toBe(
      false,
    );
    expect(
      folderPrompt({ ...base, kind: "empty", insideVault: true }, P, false, "en").defaultCancel,
    ).toBe(true);
    expect(
      folderPrompt({ ...base, kind: "vault-known", otherApps: ["Obsidian"] }, P, false, "en")
        .defaultCancel,
    ).toBe(false);
  });

  it("cannot open a missing folder it was not asked to create, or a blocked one", () => {
    expect(folderPrompt({ ...base, kind: "missing" }, P, false, "en").ok).toBeNull();
    expect(
      folderPrompt({ ...base, kind: "blocked", blocked: "not-folder" }, P, false, "ko").ok,
    ).toBeNull();
  });

  it("names every warning that applies", () => {
    const s: FolderState = {
      ...base,
      kind: "vault-new",
      marker: "newer",
      vaultId: ID,
      insideVault: true,
      nestedVaults: 2,
      projectMarkers: [".git"],
      knownHere: entry(P, OTHER_ID),
      replacedHere: true,
      knownElsewhere: entry("D:\\Old", ID),
    };
    const d = folderPrompt(s, P, false, "en").detail;
    for (const part of [
      "inside another vault",
      "2 other vaults are inside it",
      "(.git)",
      "D:\\Old",
      "A different vault is at this location",
      "opens read-only",
    ]) {
      expect(d).toContain(part);
    }
    expect(folderPrompt({ ...s, marker: "invalid" }, P, false, "en").detail).toContain(
      "cannot be read",
    );
  });
});
