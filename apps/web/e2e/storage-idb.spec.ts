// Runs the shared storage conformance suite against IdbBackend inside a real browser
// (IndexedDB, OPFS and BroadcastChannel are not available in Node). The suite and the
// backend are bundled into one script that the page loads from its own origin.
import { build } from "vite";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page } from "@playwright/test";
import { storageConformanceCases } from "@postapad/core/storage/conformance";
import { expect, test } from "./fixtures";

const entry = fileURLToPath(new URL("./support/conformance-entry.ts", import.meta.url));

async function bundle(): Promise<string> {
  const out = await build({
    configFile: false,
    logLevel: "silent",
    build: {
      write: false,
      minify: false,
      lib: { entry, formats: ["iife"], name: "PostapadConformance", fileName: "c" },
    },
  });
  const outputs = (Array.isArray(out) ? out : [out]).flatMap((o) =>
    "output" in o ? o.output : [],
  );
  const chunk = outputs.find((o) => o.type === "chunk");
  if (!chunk || chunk.type !== "chunk") throw new Error("conformance bundle missing");
  return chunk.code;
}

const cases = storageConformanceCases();

test.describe.configure({ mode: "serial" });

let context: BrowserContext;
let page: Page;
const pageProblems: string[] = [];

test.beforeAll(async ({ browser }) => {
  const code = await bundle();
  context = await browser.newContext();
  await context.route("**/__conformance.js", (route) =>
    route.fulfill({ contentType: "text/javascript", body: code }),
  );
  page = await context.newPage();
  page.on("console", (m) => {
    if (m.type() === "error") pageProblems.push(m.text());
  });
  page.on("pageerror", (e) => pageProblems.push(String(e)));
  await page.goto("/");
  await page.addScriptTag({ url: "/__conformance.js" });
});

test.afterAll(async () => {
  await context.close();
});

for (const mode of ["auto", "idb"] as const) {
  test.describe(`IdbBackend conformance (attachments: ${mode})`, () => {
    for (const c of cases) {
      test(`${c.group} > ${c.name}`, async () => {
        await page.evaluate(
          ([m, key]) => window.__conformance.run(m as "auto" | "idb", key as string),
          [mode, `${c.group} > ${c.name}`],
        );
      });
    }
  });
}

test("no console errors or page errors during the suite", () => {
  expect(pageProblems).toEqual([]);
});

test("attachments use OPFS where the browser supports it", async ({ browserName }) => {
  test.skip(browserName !== "chromium", "OPFS writable support differs per engine");
  expect(await page.evaluate(() => window.__conformance.usesOpfs())).toBe(true);
});
