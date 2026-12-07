// The remembered-secret stores against the browser's real IndexedDB (Node has none): a stored AI key survives a reload,
// is sealed (the stored record holds no plaintext), and never appears in localStorage or the page text. Chromium only.
import { build } from "vite";
import { fileURLToPath } from "node:url";
import { expect, test } from "./fixtures";

const entry = fileURLToPath(new URL("./support/secret-store-entry.ts", import.meta.url));
const SECRET = "sk-e2e-remembered-key-98765";

async function bundle(): Promise<string> {
  const out = await build({
    configFile: false,
    logLevel: "silent",
    build: {
      write: false,
      minify: false,
      lib: { entry, formats: ["iife"], name: "PostapadSecrets", fileName: "s" },
    },
  });
  const chunk = (Array.isArray(out) ? out : [out])
    .flatMap((o) => ("output" in o ? o.output : []))
    .find((o) => o.type === "chunk");
  if (!chunk || chunk.type !== "chunk") throw new Error("secret store bundle missing");
  return chunk.code;
}

interface Api {
  setAi(name: string, value: string): Promise<void>;
  getAi(name: string): Promise<string | null>;
  removeAi(name: string): Promise<void>;
  rawAiRecord(name: string): Promise<string>;
  gitRoundTrip(db: string): Promise<boolean>;
}
declare global {
  interface Window {
    __secrets: Api;
  }
}

test.beforeEach(async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "Chromium only");
  const code = await bundle();
  await context.route("**/__secrets.js", (route) =>
    route.fulfill({ contentType: "text/javascript", body: code }),
  );
  await page.goto("/");
  await page.addScriptTag({ url: "/__secrets.js" });
});

test("a remembered AI key survives a reload, is sealed, and never reaches localStorage or the page", async ({
  page,
}) => {
  await page.evaluate((v) => window.__secrets.setAi("ai:p1", v), SECRET);
  expect(await page.evaluate(() => window.__secrets.getAi("ai:p1"))).toBe(SECRET);

  await page.reload();
  await page.addScriptTag({ url: "/__secrets.js" });
  expect(await page.evaluate(() => window.__secrets.getAi("ai:p1"))).toBe(SECRET);
  expect(await page.evaluate(() => window.__secrets.getAi("ai:other"))).toBeNull();

  expect(await page.evaluate(() => window.__secrets.rawAiRecord("ai:p1"))).not.toContain(SECRET);
  const ls = await page.evaluate(() => JSON.stringify({ ...localStorage }));
  expect(ls).not.toContain(SECRET);
  expect(await page.locator("body").innerText()).not.toContain(SECRET);
  expect(await page.content()).not.toContain(SECRET);

  await page.evaluate(() => window.__secrets.removeAi("ai:p1"));
  expect(await page.evaluate(() => window.__secrets.getAi("ai:p1"))).toBeNull();
});

test("the git token record store keeps a record across a reload", async ({ page }) => {
  expect(await page.evaluate(() => window.__secrets.gitRoundTrip("postapad-e2e-git-secrets"))).toBe(
    true,
  );
});
