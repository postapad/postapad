// Settings > Plugins: install from a package file (unsigned and signed), consent for new and grown permissions, turning a
// plugin on and off, uninstall keeping its data, and removing the data. The fixture packages are built here in plain
// Node (a STORE-only zip, SHA-256 hashes, an ed25519 signature) so the app's own reader and verifier are what is tested.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { openSettingsCategory } from "./support/settings";

const MAIN = String.raw`
export async function activate(port) {
  let next = 1;
  const pending = new Map();
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = next++;
    pending.set(id, { resolve, reject });
    port.postMessage({ id, method, params });
  });
  port.onmessage = (m) => {
    const d = m.data;
    if (d && typeof d.method === "string") {
      port.postMessage(d.method === "ping" ? { id: d.id, result: {} } : { id: d.id, error: { code: "unsupported" } });
      return;
    }
    if (d && typeof d.id === "number" && pending.has(d.id)) {
      const p = pending.get(d.id);
      pending.delete(d.id);
      if ("error" in d) p.reject(d.error); else p.resolve(d.result);
    }
  };
  await call("plugin.hello", { api: "1.0" });
  await call("storage.set", { key: "hello", value: "yes" });
}
`;

const ID = "fixture-plugin";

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

interface Options {
  version?: string;
  permissions?: string[];
  signed?: boolean;
  /** Sign, then change the manifest so the signature no longer matches. */
  breakSignature?: boolean;
}

function buildPackage(o: Options = {}): { name: string; mimeType: string; buffer: Buffer } {
  const main = Buffer.from(MAIN);
  const manifest = {
    manifestVersion: 1,
    id: ID,
    name: { en: "Fixture plugin", ko: "시험 플러그인" },
    description: { en: "A plugin made by the browser test" },
    version: o.version ?? "1.0.0",
    api: "1.0",
    publisher: "e2e",
    license: "MIT",
    main: "main.js",
    permissions: o.permissions ?? ["notes.read", "storage"],
    net: [],
    contributes: { commands: [{ id: "probe", title: { en: "Probe" } }] },
    files: { "main.js": "sha256-" + createHash("sha256").update(main).digest("base64") },
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  const entries = [
    { name: "manifest.json", data: manifestBytes },
    { name: "main.js", data: main },
  ];
  if (o.signed) {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
    const signedOver = o.breakSignature
      ? Buffer.from(JSON.stringify({ ...manifest, version: "0.0.1" }))
      : manifestBytes;
    const sig = sign(null, signedOver, privateKey);
    entries.push({
      name: "signature",
      data: Buffer.from(
        JSON.stringify({
          v: 1,
          alg: "ed25519",
          key: raw.toString("base64"),
          sig: sig.toString("base64"),
        }),
      ),
    });
  }
  return {
    name: `${ID}-${o.version ?? "1.0.0"}.postapad-plugin`,
    mimeType: "application/zip",
    buffer: zip(entries),
  };
}

interface Hook {
  data(id: string, key: string): Promise<unknown>;
  runCommand(id: string, local: string): Promise<void>;
}
async function openSettings(page: Page): Promise<Locator> {
  await page.goto("/");
  await page.getByTestId("menu-help").waitFor();
  await page.waitForFunction(() => !!window.__postapadPlugins);
  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("dialog").getByRole("combobox").fill("settings");
  await page.keyboard.press("Enter");
  const dialog = page.getByTestId("settings-dialog");
  await expect(dialog).toBeVisible();
  await openSettingsCategory(page, "plugins");
  const section = dialog.getByTestId("plugins-section");
  await section.scrollIntoViewIfNeeded();
  return section;
}

const stored = (page: Page, key = "hello"): Promise<unknown> =>
  page.evaluate(
    ([i, k]) => (window as unknown as { __postapadPlugins: Hook }).__postapadPlugins.data(i!, k!),
    [ID, key],
  );

test("install from a file asks for consent, turns on, and uninstall keeps the data until it is removed", async ({
  page,
}) => {
  const section = await openSettings(page);
  // First-party plugins are installed on the first start, so the list is not empty: this one is just not there.
  await expect(section.getByTestId("plugin-install-file")).toBeAttached();
  await expect(section.getByTestId(`plugin-row-${ID}`)).toHaveCount(0);

  // Cancel installs nothing.
  await section.getByTestId("plugin-install-file").setInputFiles(buildPackage());
  const consent = section.getByTestId("plugin-consent");
  await expect(consent).toContainText("Fixture plugin");
  await expect(consent.getByTestId("plugin-signature")).toHaveText("Not verified");
  await expect(consent.locator('[data-perm="notes.read"]')).toBeVisible();
  await expect(consent.getByTestId("plugin-sha")).toHaveText(/^[0-9a-f]{64}$/);
  // A plugin that can read notes and is not verified is told to be trusted code: it can leak what it reads.
  await expect(consent.getByTestId("plugin-unverified")).toContainText("trusted code");
  await expect(consent.getByTestId("plugin-leak-warning")).toContainText("could still send them");
  await consent.getByTestId("plugin-consent-cancel").click();
  await expect(section.getByTestId(`plugin-row-${ID}`)).toHaveCount(0);

  // Allow installs and turns it on; the plugin runs and stores something.
  await section.getByTestId("plugin-install-file").setInputFiles(buildPackage());
  await section.getByTestId("plugin-consent-allow").click();
  const row = section.getByTestId(`plugin-row-${ID}`);
  await expect(row).toHaveAttribute("data-state", "active");
  await expect(section.getByTestId(`plugin-enabled-${ID}`)).toBeChecked();
  // A plugin runs only when something of it is used: running its command starts it, and it stores something.
  await page.evaluate((id) => window.__postapadPlugins!.runCommand(id, "probe"), ID);
  await expect.poll(() => stored(page)).toBe("yes");

  // Turn off and on again.
  await section.getByTestId(`plugin-enabled-${ID}`).uncheck();
  await expect(row).toHaveAttribute("data-state", "off");
  // click(), not check(): the box is redrawn from the latest stored list, and a redraw that was already reading
  // before the click can put the box back for a moment. The newest redraw wins, so the state ends up "active".
  await section.getByTestId(`plugin-enabled-${ID}`).click();
  await expect(row).toHaveAttribute("data-state", "active");
  await expect(section.getByTestId(`plugin-enabled-${ID}`)).toBeChecked();

  // Uninstall asks first and keeps the data.
  await section.getByTestId(`plugin-uninstall-${ID}`).click();
  await section.getByTestId(`plugin-uninstall-yes-${ID}`).click();
  await expect(row).toHaveCount(0);
  expect(await stored(page)).toBe("yes");
  const orphan = section.getByTestId(`plugin-orphan-${ID}`);
  await expect(orphan).toBeVisible();

  // Remove plugin data.
  await section.getByTestId(`plugin-orphan-remove-${ID}`).click();
  await section.getByTestId(`plugin-data-yes-${ID}`).click();
  await expect(orphan).toHaveCount(0);
  expect(await stored(page)).toBeNull();
});

test("an update that asks for more permissions shows what is new and asks again", async ({
  page,
}) => {
  const section = await openSettings(page);
  await section.getByTestId("plugin-install-file").setInputFiles(buildPackage());
  await section.getByTestId("plugin-consent-allow").click();
  await expect(section.getByTestId(`plugin-row-${ID}`)).toHaveAttribute("data-state", "active");

  await section
    .getByTestId("plugin-install-file")
    .setInputFiles(
      buildPackage({ version: "1.1.0", permissions: ["notes.read", "items.write", "storage"] }),
    );
  const consent = section.getByTestId("plugin-consent");
  await expect(consent.getByTestId("plugin-version")).toHaveText("1.0.0 → 1.1.0");
  await expect(consent.locator('[data-perm="items.write"] .plugin-new')).toBeVisible();
  await expect(consent.locator('[data-perm="notes.read"] .plugin-new')).toHaveCount(0);
  await consent.getByTestId("plugin-consent-allow").click();
  await expect(section.getByTestId(`plugin-row-${ID}`)).toContainText("1.1.0");
  await expect(section.getByTestId(`plugin-row-${ID}`)).toHaveAttribute("data-state", "active");
});

test("a signed package shows its signature state; a broken signature or a non-package is refused", async ({
  page,
}) => {
  const section = await openSettings(page);
  const hasEd25519 = await page.evaluate(async () => {
    try {
      await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
      return true;
    } catch {
      return false;
    }
  });
  test.skip(!hasEd25519, "this browser has no ed25519");

  await section
    .getByTestId("plugin-install-file")
    .setInputFiles(buildPackage({ signed: true, breakSignature: true }));
  await expect(section.getByTestId("plugins-message")).toContainText("signature does not match");
  await expect(section.getByTestId("plugin-consent")).toHaveCount(0);

  await section.getByTestId("plugin-install-file").setInputFiles({
    name: "notes.postapad-plugin",
    mimeType: "application/zip",
    buffer: Buffer.from("this is not a zip"),
  });
  await expect(section.getByTestId("plugins-message")).toContainText(
    "not a readable plugin package",
  );

  await section.getByTestId("plugin-install-file").setInputFiles(buildPackage({ signed: true }));
  await expect(section.getByTestId("plugin-consent").getByTestId("plugin-signature")).toHaveText(
    "Signed, publisher not verified",
  );
});

test("a failure while reading or installing a package is shown, never silent", async ({
  page,
  allowProblems,
}) => {
  // Other plugin-list loaders also hit the broken storage and report it; only that injected error is tolerated.
  const problems = allowProblems();
  const section = await openSettings(page);
  const message = section.getByTestId("plugins-message");
  const file = section.getByTestId("plugin-install-file");

  // Storage fails while the package is being checked: the file picker must still answer.
  await page.evaluate(() => {
    const w = window as unknown as { __realTx?: IDBDatabase["transaction"] };
    w.__realTx = IDBDatabase.prototype.transaction;
    const real = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (
      this: IDBDatabase,
      ...a: Parameters<typeof real>
    ) {
      // Only the plugin database fails, so nothing else in the page trips over it.
      if (/plugin/i.test(this.name)) throw new Error("storage is broken");
      return real.apply(this, a);
    };
  });
  await file.setInputFiles(buildPackage());
  await expect(message).toContainText("Something went wrong with the plugin");
  await expect(message).toContainText("storage is broken");
  await expect(section.getByTestId("plugin-consent")).toHaveCount(0);

  // Storage works again: the same file opens normally (the input was reset, and nothing is stuck busy).
  await page.evaluate(() => {
    const w = window as unknown as { __realTx: IDBDatabase["transaction"] };
    IDBDatabase.prototype.transaction = w.__realTx;
  });
  await file.setInputFiles(buildPackage());
  await expect(section.getByTestId("plugin-consent")).toContainText("Fixture plugin");

  // Storage fails at the Allow step: the message is shown there too.
  await page.evaluate(() => {
    const real = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (
      this: IDBDatabase,
      ...a: Parameters<typeof real>
    ) {
      // Only the plugin database fails, so nothing else in the page trips over it.
      if (/plugin/i.test(this.name)) throw new Error("storage is broken");
      return real.apply(this, a);
    };
  });
  await section.getByTestId("plugin-consent-allow").click();
  await expect(message).toContainText("Something went wrong with the plugin");
  expect(problems.csp).toEqual([]);
  expect(problems.pageErrors.every((m) => m.includes("storage is broken"))).toBe(true);
});

test("a render error in the Plugins section shows a message and the rail keeps working", async ({
  page,
}) => {
  await openSettings(page);
  // Make the next render of the plugin list throw: the section's own fallback appears, Settings does not freeze.
  await page.evaluate(() => {
    return (
      window as unknown as { __postapadPlugins: { breakRender(): Promise<void> } }
    ).__postapadPlugins.breakRender();
  });
  await page.getByTestId("settings-cat-general").click();
  await expect(page.getByTestId("settings-panel-general")).toBeVisible();
  await page.getByTestId("settings-cat-plugins").click();
  await expect(page.getByTestId("settings-section-error")).toContainText("could not be shown");
  await page.getByTestId("settings-cat-general").click();
  await expect(page.getByTestId("settings-panel-general")).toBeVisible();
});
