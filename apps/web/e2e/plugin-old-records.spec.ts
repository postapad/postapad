// Plugin records that an older web version stored (before API 1.1 they had no `netUser`) must still load: the Plugins
// section lists them and "Install from file" still shows the consent panel.
import { createHash } from "node:crypto";
import { expect, test } from "./fixtures";
import { openSettingsCategory } from "./support/settings";

function crc32(b: Buffer): number {
  let c = ~0;
  for (const x of b) {
    c ^= x;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
}

function zip(entries: { name: string; data: Buffer }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt32LE(crc32(e.data), 14);
    h.writeUInt32LE(e.data.length, 18);
    h.writeUInt32LE(e.data.length, 22);
    h.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt32LE(crc32(e.data), 16);
    c.writeUInt32LE(e.data.length, 20);
    c.writeUInt32LE(e.data.length, 24);
    c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE(offset, 42);
    locals.push(h, name, e.data);
    centrals.push(c, name);
    offset += 30 + name.length + e.data.length;
  }
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

function fixturePackage(): { name: string; mimeType: string; buffer: Buffer } {
  const main = Buffer.from("export async function activate() {}\n");
  const manifest = {
    manifestVersion: 1,
    id: "old-record-fixture",
    name: { en: "Old record fixture" },
    description: { en: "Installed after an old record was stored" },
    version: "1.0.0",
    api: "1.0",
    publisher: "e2e",
    license: "MIT",
    main: "main.js",
    permissions: ["storage"],
    net: [],
    contributes: {},
    files: { "main.js": "sha256-" + createHash("sha256").update(main).digest("base64") },
  };
  return {
    name: "old-record-fixture-1.0.0.postapad-plugin",
    mimeType: "application/zip",
    buffer: zip([
      { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) },
      { name: "main.js", data: main },
    ]),
  };
}

test("plugins stored without netUser still list, and install from file shows the consent panel", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByTestId("menu-help").waitFor();
  await page.waitForFunction(() => !!window.__postapadPlugins);
  // Install one, then rewrite every stored record the way an older version stored them.
  await page.evaluate(() =>
    window.__postapadPlugins!.install("export async function activate() {}"),
  );
  const stripped = await page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open("postapad-plugins");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction("plugins", "readwrite");
          const store = tx.objectStore("plugins");
          let n = 0;
          store.openCursor().onsuccess = (e) => {
            const cur = (e.target as IDBRequest<IDBCursorWithValue | null>).result;
            if (!cur) return;
            const rec = cur.value as { manifest: { netUser?: unknown } };
            delete rec.manifest.netUser;
            cur.update(rec);
            n++;
            cur.continue();
          };
          tx.oncomplete = () => {
            db.close();
            resolve(n);
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
  );
  expect(stripped).toBeGreaterThan(0);
  await page.reload();
  await page.getByTestId("menu-help").waitFor();
  await page.waitForFunction(() => !!window.__postapadPlugins);
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  await openSettingsCategory(page, "plugins");
  const section = page.getByTestId("settings-dialog").getByTestId("plugins-section");
  await expect(section.locator('[data-testid^="plugin-row-"]').first()).toBeVisible();
  await section.getByTestId("plugin-install-file").setInputFiles(fixturePackage());
  await expect(section.getByTestId("plugin-consent")).toContainText("Old record fixture");
});
