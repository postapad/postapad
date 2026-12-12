// Git backup on the desktop, against a fake GitHub served on loopback (the app's main process sends its GitHub
// requests there; the token never reaches the page). Needs the sidecar binary (cargo build -p postapad-cli).
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeGitHub } from "../../../packages/git-sync/test/support/fake-github";
import { allMd, expect, newNote, settled, test as base } from "./support/desktop";
import { openSettingsCategory } from "../../web/e2e/support/settings";
import { startFakeGitHub, type FakeGitHubServer } from "./support/fake-github-server";

const TOKEN = "github_pat_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4";

const test = base.extend<{ gh: FakeGitHubServer }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright fixtures take a destructuring pattern
  gh: async ({}, use) => {
    const gh = await startFakeGitHub(new FakeGitHub({ token: TOKEN, gitBlobIds: true }));
    await use(gh);
    await gh.close();
  },
  extraEnv: async ({ gh }, use) => {
    await use({ POSTAPAD_GITHUB_API: gh.origin });
  },
});

test.use({ actionTimeout: 15_000 });

test("connects with a token, pushes a backup, and keeps an edit made on disk during a pull", async ({
  desktop: d,
  gh,
}) => {
  test.setTimeout(120_000);
  const page = d.page;
  // The vault is connected: the app has a sidecar-backed vault and can create and save a note.
  const id = await newNote(d, "Hello\nline two\nline three\n");
  await settled(d, id);
  const vaultOk = await page.evaluate(async () => {
    const api = (
      globalThis as unknown as {
        postapadDesktop: { vault: { current(): Promise<{ available: boolean } | null> } };
      }
    ).postapadDesktop;
    return (await api.vault.current())?.available ?? false;
  });
  expect(vaultOk, "the desktop vault is connected").toBe(true);

  await page.getByRole("menuitem", { name: "File", exact: true }).click();
  await page.getByTestId("cmd-app.settings").click();
  await openSettingsCategory(page, "git");
  await page.getByTestId("git-repo-input").fill("alice/notes");
  await page.getByTestId("git-token-input").fill(TOKEN);
  await page.getByTestId("git-connect").click();
  await expect(page.getByTestId("git-connected")).toBeVisible();
  const status = await page.evaluate(() =>
    (
      globalThis as unknown as {
        postapadDesktop: { github: { status(): Promise<{ target: { name: string } | null }> } };
      }
    ).postapadDesktop.github.status(),
  );
  expect(status.target?.name).toBe("notes");

  // First push into the empty repository: the note, and the vault's own vault.json.
  await page.getByTestId("git-sync").click();
  await expect(page.getByTestId("git-last-sync")).toContainText("done");
  const files = gh.fake.files();
  const rel = allMd(d.vault)[0]!;
  expect(Object.keys(files)).toContain(rel);
  expect(files[".postapad/vault.json"]).toBe(
    readFileSync(join(d.vault, ".postapad", "vault.json"), "utf8"),
  );

  // The sync state is a file main keeps in user data (one per vault), not in the page's storage.
  const stateDir = join(d.userData, "git-state");
  const stateFiles = readdirSync(stateDir).sort();
  expect(stateFiles).toHaveLength(2);
  const read = (name: string): unknown => JSON.parse(readFileSync(join(stateDir, name), "utf8"));
  const saved = read(stateFiles.find((f) => !f.endsWith(".base.json"))!) as {
    state: { repo: { name: string }; base: { commit: string } | null };
  };
  const base = read(stateFiles.find((f) => f.endsWith(".base.json"))!) as { commit: string };
  expect(saved.state.repo.name).toBe("notes");
  expect(base.commit).toBe(saved.state.base?.commit);

  // Another device changes line two; while this device pulls it, a program edits line three on disk.
  const pushed = files[rel]!;
  gh.fake.seed({ ...files, [rel]: pushed.replace("line two", "line two REMOTE") });
  const held = gh.holdNext("/git/blobs/");
  await page.getByTestId("git-sync").click();
  await Promise.race([
    held.arrived,
    new Promise((_, no) =>
      setTimeout(() => no(new Error("the pull never read the changed note")), 20_000),
    ),
  ]);
  const abs = join(d.vault, ...rel.split("/"));
  const external = readFileSync(abs, "utf8").replace("line three", "line three EXTERNAL");
  writeFileSync(abs, external, "utf8");
  held.release();
  await expect(page.getByTestId("git-sync")).toBeEnabled();
  // Never overwritten: the file is exactly what the program wrote.
  expect(readFileSync(abs, "utf8")).toBe(external);

  // The next sync converges: both edits are merged on disk and pushed.
  await page.getByTestId("git-sync").click();
  await expect(page.getByTestId("git-sync")).toBeEnabled();
  await expect(page.getByTestId("git-last-sync")).toContainText("done");
  const merged = readFileSync(abs, "utf8");
  expect(merged).toContain("line two REMOTE");
  expect(merged).toContain("line three EXTERNAL");
  expect(gh.fake.files()[rel]).toBe(merged);
});
