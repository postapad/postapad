// Import from and export to other note apps through the File menu, driven by the hand-written corpus in
// fixtures/interop (docs/IMPORT-EXPORT.md). Expected note texts are compared with ids (and, where a source file
// time is used, created/updated) left out: new ids are made by the app and file times belong to the test machine.
import { readFile, readdir, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { readZip } from "@postapad/core";
import { expect, test } from "./fixtures";
import { deflateZip, type FixtureEntry } from "./zip-fixture";

const ROOT = fileURLToPath(new URL("../../../fixtures/interop/", import.meta.url));

interface ImportCase {
  id: string;
  app: string;
  input: string;
  notes: {
    id: string;
    group: string;
    trashed: boolean;
    text: string;
    attachments: { name: string; file: string }[];
  }[];
  lossy: Record<string, number>;
  skipped: { path: string }[];
}
interface ExportCase {
  id: string;
  notes: {
    id: string;
    group: string;
    file: string;
    attachments: { name: string; file: string }[];
  }[];
  files: { path: string; file: string }[];
  lossy: Record<string, number>;
}
const manifest = JSON.parse(await readFile(join(ROOT, "manifest.json"), "utf8")) as {
  context: { now: number; offsetMinutes: number };
  imports: ImportCase[];
  exports: ExportCase[];
};
const importCase = (id: string): ImportCase => manifest.imports.find((c) => c.id === id)!;
const exportCase = (id: string): ExportCase => manifest.exports.find((c) => c.id === id)!;

type Hook = {
  ids(): string[];
  stored(): Promise<{ id: string; group: string; trashed: boolean }[]>;
  text(id: string): Promise<string>;
  setBody(id: string, body: string): Promise<void>;
  createRaw(text: string, group: string): Promise<string>;
  putBlob(id: string, name: string, bytes: number[]): Promise<void>;
  blob(id: string, name: string): Promise<number[] | null>;
  blobNames(id: string): Promise<string[]>;
};
const call = <K extends keyof Hook>(
  page: Page,
  method: K,
  ...args: Parameters<Hook[K]>
): Promise<Awaited<ReturnType<Hook[K]>>> =>
  page.evaluate(
    ([m, a]) =>
      (globalThis as unknown as Record<string, Record<string, (...x: unknown[]) => unknown>>)
        .__postapadTest![m as string]!(...(a as unknown[])),
    [method, args] as const,
  ) as Promise<Awaited<ReturnType<Hook[K]>>>;

async function walk(dir: string): Promise<FixtureEntry[]> {
  const out: FixtureEntry[] = [];
  for (const rel of (await readdir(dir, { recursive: true })) as string[]) {
    const full = join(dir, rel);
    if ((await stat(full)).isFile())
      out.push({ name: rel.replaceAll("\\", "/"), data: await readFile(full) });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : 1));
}

const norm = (text: string, ignoreTimes: boolean): string => {
  const t = text.replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, "ID");
  return ignoreTimes ? t.replace(/^(created|updated): [^\r\n]*\r?\n/gm, "") : t;
};

async function openImport(page: Page, command: string) {
  await page.getByRole("menuitem", { name: "File" }).click();
  await page.getByTestId("submenu-import").click();
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByTestId(`cmd-${command}`).click(),
  ]);
  return chooser;
}

async function openExport(page: Page, command: string) {
  await page.getByRole("menuitem", { name: "File" }).click();
  await page.getByTestId("submenu-export").click();
  return page.getByTestId(`cmd-${command}`).click();
}

// The corpus was made in this time zone; notes without a stored offset are written in the local one.
test.use({ timezoneId: "Asia/Seoul" });

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(manifest.context.now);
  await page.goto("/");
  await page.waitForFunction(() => "__postapadTest" in globalThis);
});

/** Checks the preview against the manifest, imports, then compares every stored note with the expected text. */
async function importAndCompare(
  page: Page,
  c: ImportCase,
  label: string,
  ignoreTimes: boolean,
): Promise<void> {
  const preview = page.getByTestId("interop-preview");
  await expect(preview).toBeVisible();
  await expect(page.getByTestId("interop-counts")).toContainText(`${c.notes.length} notes`);
  const group = (await page.getByTestId("interop-group").textContent())!;
  expect(group).toMatch(new RegExp(`^Imported/${label} \\d{4}-\\d{2}-\\d{2}$`));
  const lossy = Object.entries(c.lossy);
  if (lossy.length === 0) await expect(page.getByTestId("interop-no-loss")).toBeVisible();
  else {
    await expect(page.locator("[data-testid=interop-lossy] li")).toHaveCount(lossy.length);
    for (const [kind, n] of lossy)
      await expect(page.locator(`[data-loss="${kind}"]`)).toContainText(`: ${n}`);
  }
  if (c.skipped.length > 0)
    await expect(page.getByTestId("interop-skipped")).toContainText(`${c.skipped.length} files`);
  else await expect(page.getByTestId("interop-skipped")).toHaveCount(0);

  await page.getByTestId("interop-confirm").click();
  await expect(page.getByTestId("interop-report")).toBeVisible();
  await expect(page.getByTestId("interop-report-text")).toContainText(
    `Notes added: ${c.notes.length}`,
  );

  const stored = await call(page, "stored");
  expect(stored).toHaveLength(c.notes.length);
  expect(stored.filter((s) => s.trashed)).toHaveLength(c.notes.filter((n) => n.trashed).length);
  const actual = await Promise.all(
    stored.map(async (s) => ({
      ...s,
      text: norm(await call(page, "text", s.id), ignoreTimes),
    })),
  );
  const pool = [...actual];
  for (const n of c.notes) {
    const want = norm(await readFile(join(ROOT, n.text), "utf8"), ignoreTimes);
    const at = pool.findIndex((a) => a.text === want);
    expect(at, `no stored note matches ${n.text}`).toBeGreaterThanOrEqual(0);
    const got = pool.splice(at, 1)[0]!;
    expect(got.group).toBe(n.group === "" ? group : `${group}/${n.group}`);
    expect(got.trashed).toBe(n.trashed);
    const names = await call(page, "blobNames", got.id);
    expect([...names].sort()).toEqual(n.attachments.map((a) => a.name).sort());
    for (const a of n.attachments) {
      const bytes = await call(page, "blob", got.id, a.name);
      expect(Buffer.from(bytes ?? [])).toEqual(await readFile(join(ROOT, a.file)));
    }
  }
}

test.describe("import from a folder", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "folder upload is tested in Chromium");

  test("Obsidian vault (folder)", async ({ page }) => {
    const c = importCase("obsidian-basic");
    const chooser = await openImport(page, "file.import.obsidianFolder");
    await chooser.setFiles(join(ROOT, c.input));
    await importAndCompare(page, c, "Obsidian", true);
  });

  test("Markdown folder", async ({ page }) => {
    const c = importCase("markdown-basic");
    const chooser = await openImport(page, "file.import.markdownFolder");
    await chooser.setFiles(join(ROOT, c.input));
    await importAndCompare(page, c, "Markdown", true);
  });
});

test.describe("import from an archive", () => {
  const zipOf = async (c: ImportCase) => ({
    name: `${c.id}.zip`,
    mimeType: "application/zip",
    buffer: deflateZip(await walk(join(ROOT, c.input))),
  });

  test("Obsidian vault (.zip)", async ({ page }) => {
    const c = importCase("obsidian-basic");
    const chooser = await openImport(page, "file.import.obsidianZip");
    await chooser.setFiles(await zipOf(c));
    await importAndCompare(page, c, "Obsidian", true);
  });

  test("Notion export (.zip)", async ({ page }) => {
    const c = importCase("notion-basic");
    const chooser = await openImport(page, "file.import.notion");
    await chooser.setFiles(await zipOf(c));
    await importAndCompare(page, c, "Notion", true);
  });

  test("Google Keep Takeout (.zip), with a trashed note", async ({ page }) => {
    const c = importCase("keep-basic");
    const chooser = await openImport(page, "file.import.keep");
    await chooser.setFiles(await zipOf(c));
    await importAndCompare(page, c, "Google Keep", false);
  });

  test("Markdown folder (.zip)", async ({ page }) => {
    const c = importCase("markdown-basic");
    const chooser = await openImport(page, "file.import.markdownZip");
    await chooser.setFiles(await zipOf(c));
    await importAndCompare(page, c, "Markdown", true);
  });

  test("something that is not a ZIP is refused with a message", async ({ page }) => {
    const chooser = await openImport(page, "file.import.keep");
    await chooser.setFiles({
      name: "bad.zip",
      mimeType: "application/zip",
      buffer: Buffer.from("no"),
    });
    await expect(page.getByTestId("io-status")).toContainText("not a ZIP archive");
    expect(await call(page, "stored")).toHaveLength(0);
  });
});

test("Evernote (.enex) file", async ({ page }) => {
  const c = importCase("enex-basic");
  const dir = join(ROOT, c.input);
  const chooser = await openImport(page, "file.import.enex");
  await chooser.setFiles(
    (await walk(dir)).map((f) => ({ name: f.name, mimeType: "application/xml", buffer: f.data })),
  );
  await importAndCompare(page, c, "Evernote", false);
});

const flagmarkFiles = async (c: ImportCase) =>
  (await walk(join(ROOT, c.input))).map((f) => ({
    name: f.name,
    mimeType: "text/markdown",
    buffer: f.data,
  }));

test.describe("Flagmark", () => {
  test("a review is imported with its text byte for byte; other files are skipped", async ({
    page,
  }) => {
    const c = importCase("flagmark-basic");
    const chooser = await openImport(page, "file.import.flagmark");
    await chooser.setFiles(await flagmarkFiles(c));
    await importAndCompare(page, c, "Flagmark", true);
    const original = await readFile(join(ROOT, "flagmark/basic/input/Quarterly review.md"), "utf8");
    const texts = await Promise.all(
      (await call(page, "stored")).map((s) => call(page, "text", s.id)),
    );
    expect(texts.some((t) => t.endsWith("---" + String.fromCharCode(10) + original))).toBe(true);
  });

  test("importing a review of the same PDF again keeps both unless the user chooses update", async ({
    page,
  }) => {
    const c = importCase("flagmark-basic");
    const files = (await flagmarkFiles(c)).filter((f) => f.name === "Quarterly review.md");
    await (await openImport(page, "file.import.flagmark")).setFiles(files);
    await page.getByTestId("interop-confirm").click();
    await page.getByTestId("interop-close").click();
    const first = (await call(page, "stored"))[0]!.id;
    await call(page, "setBody", first, "my own words\n");
    const edited = await call(page, "text", first);

    // Default: keep both. The stored note is not touched.
    await (await openImport(page, "file.import.flagmark")).setFiles(files);
    await expect(page.getByTestId("interop-matches")).toBeVisible();
    await expect(page.getByTestId("interop-match-keep")).toBeChecked();
    await page.getByTestId("interop-confirm").click();
    await page.getByTestId("interop-close").click();
    expect(await call(page, "stored")).toHaveLength(2);
    expect(await call(page, "text", first)).toBe(edited);

    // Update: the stored note gets the file's text as its body, and no note is added.
    await (await openImport(page, "file.import.flagmark")).setFiles(files);
    await page.getByTestId("interop-match-update").check();
    await page.getByTestId("interop-confirm").click();
    await expect(page.getByTestId("interop-report-text")).toContainText("Notes updated");
    expect(await call(page, "stored")).toHaveLength(2);
    const updated = await call(page, "text", first);
    const original = await readFile(join(ROOT, "flagmark/basic/input/Quarterly review.md"), "utf8");
    expect(updated.endsWith("---" + String.fromCharCode(10) + original)).toBe(true);
    expect(updated).toContain('title: "Review: Quarterly report.pdf"');
  });

  test("Open Flagmark opens the site in a new tab", async ({ page }) => {
    await page.getByRole("menuitem", { name: "File" }).click();
    await page.getByTestId("submenu-import").click();
    const [popup] = await Promise.all([
      page.waitForEvent("popup"),
      page.getByTestId("cmd-file.open.flagmark").click(),
    ]);
    expect(popup.url()).toContain("flagmark.isaack.dev");
  });
});

test("the preview can be cancelled and nothing is stored", async ({ page }) => {
  const c = importCase("keep-basic");
  const chooser = await openImport(page, "file.import.keep");
  await chooser.setFiles({
    name: "k.zip",
    mimeType: "application/zip",
    buffer: deflateZip(await walk(join(ROOT, c.input))),
  });
  await expect(page.getByTestId("interop-preview")).toBeVisible();
  await page.getByTestId("interop-cancel").click();
  await expect(page.getByTestId("interop-preview")).toBeHidden();
  expect(await call(page, "stored")).toHaveLength(0);
});

test("importing never overwrites a note with the same id, and the import can be undone", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "folder upload is tested in Chromium");
  const dir = join(ROOT, "obsidian/export/input");
  // The files are Postapad notes with ids: importing them twice meets the same ids again.
  await (await openImport(page, "file.import.obsidianFolder")).setFiles(dir);
  await page.getByTestId("interop-confirm").click();
  await page.getByTestId("interop-close").click();
  const first = await call(page, "stored");
  expect(first).toHaveLength(2);
  const edited = first[0]!.id;
  await call(page, "setBody", edited, "my own edit\n");
  const before = await call(page, "text", edited);

  await (await openImport(page, "file.import.obsidianFolder")).setFiles(dir);
  await expect(page.getByTestId("interop-conflicts")).toContainText("2 notes");
  await page.getByTestId("interop-confirm").click(); // default: keep both with a new id
  await expect(page.getByTestId("interop-report-text")).toContainText("Kept both (new id): 2");
  expect(await call(page, "text", edited)).toBe(before);
  expect(await call(page, "stored")).toHaveLength(4);

  await page.getByTestId("interop-undo").click();
  await expect(page.getByTestId("interop-undone")).toBeVisible();
  const after = await call(page, "stored");
  const firstIds = new Set(first.map((s) => s.id));
  const inNewGroup = after.filter((s) => !firstIds.has(s.id));
  expect(inNewGroup.length).toBeGreaterThan(0);
  expect(inNewGroup.every((s) => s.trashed)).toBe(true);
  expect(await call(page, "text", edited)).toBe(before);
});

test.describe("export", () => {
  // The same clock and time zone as the corpus, so the files can be compared byte for byte.
  test.use({ timezoneId: "Asia/Seoul" });

  test.beforeEach(async ({ page }) => {
    await page.clock.setFixedTime(manifest.context.now);
  });

  async function seed(page: Page, c: ExportCase): Promise<void> {
    for (const n of c.notes) {
      const text = await readFile(join(ROOT, n.file), "utf8");
      const id = await call(page, "createRaw", text, n.group);
      expect(id).toBe(n.id);
      for (const a of n.attachments) {
        const bytes = [...(await readFile(join(ROOT, a.file)))];
        await call(page, "putBlob", n.id, a.name, bytes);
      }
    }
  }

  test("Obsidian vault (.zip) matches the corpus", async ({ page }) => {
    const c = exportCase("obsidian-export");
    await seed(page, c);
    const [dl] = await Promise.all([
      page.waitForEvent("download"),
      openExport(page, "file.export.obsidian"),
    ]);
    expect(dl.suggestedFilename()).toBe("postapad-obsidian-2026-12-08.zip");
    const entries = readZip(new Uint8Array(await readFile((await dl.path())!)));
    expect(entries.map((e) => e.name).sort()).toEqual(c.files.map((f) => f.path).sort());
    for (const f of c.files) {
      const got = entries.find((e) => e.name === f.path)!;
      expect(Buffer.from(got.data)).toEqual(await readFile(join(ROOT, f.file)));
    }
    await expect(page.getByTestId("interop-report")).toBeVisible();
    await expect(page.getByTestId("interop-report-text")).toContainText("Notes exported: 2");
  });

  test("Flagmark review writes the open note's body byte for byte", async ({ page }) => {
    const c = exportCase("flagmark-export");
    await seed(page, c);
    await page.getByTestId("note-row").first().locator(".note-open").click();
    await expect(page.locator(".cm-content")).toContainText(/\S/);
    const [dl] = await Promise.all([
      page.waitForEvent("download"),
      openExport(page, "file.export.flagmark"),
    ]);
    expect(dl.suggestedFilename()).toMatch(/\.md$/);
    expect(await readFile((await dl.path())!)).toEqual(
      await readFile(join(ROOT, c.files[0]!.file)),
    );
    await expect(page.getByTestId("interop-report-text")).toContainText(
      "Properties the other app cannot hold, left out: 2",
    );
  });

  test("Evernote (.enex) matches the corpus and the report lists what was lost", async ({
    page,
  }) => {
    const c = exportCase("enex-export");
    await seed(page, c);
    const [dl] = await Promise.all([
      page.waitForEvent("download"),
      openExport(page, "file.export.enex"),
    ]);
    expect(dl.suggestedFilename()).toBe("postapad-2026-12-08.enex");
    const got = await readFile((await dl.path())!);
    expect(got).toEqual(await readFile(join(ROOT, c.files[0]!.file)));
    const report = page.getByTestId("interop-report-text");
    await expect(report).toContainText("Labels written as plain text: 1");
    await expect(report).toContainText("Dates written as plain text: 1");
    await expect(report).toContainText("Links between notes written as plain text: 1");
    await expect(report).toContainText("Properties the other app cannot hold, left out: 1");
  });
});
